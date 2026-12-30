import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, existsSync, fsyncSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { channelKey, shq, TokenUsageSchema, type Assignment } from "../adapters/types.js";
import type { TickmarkrConfig } from "../config/config.js";
import { graphDefinitionHash, stateDirName, taskContentDigest, taskDefinitionFingerprint, tickmarkrDir } from "../graph/graph.js";
import { filesGlob } from "../graph/files-glob.js";
import { GATE_NAMES, TIERS, validateGraph, type GateName, type RunGraph, type Task, type TaskStatus } from "../graph/schema.js";
import { channelRouteIdentity, modelProvider } from "../route/preference.js";
import { buildProfile, classify, type ProfileDiscount, type RoutingProfile } from "../route/profile.js";
import {
  DecisionEventSchema,
  trackJournalRows,
  type DecisionEvent,
  type DecisionEventWrite,
  type JournalSourceRow,
  type TrackedJournalRow,
} from "./protocol.js";
import { gitSync, rawGitBytes, PRESERVE_COMMIT_SUBJECT, PRESERVE_PRODUCER_TRAILER } from "./git.js";
import { assertGitTrust, protectedGitEnv, trustedCommonDir } from "./git-trust.js";
import { engagementFields, foldEngagementSpec, graphSpecIdentity } from "./engagement-spec.js";
import { isPidLive, ownsApprovalSerialization, withApprovalRecoveryLock } from "./lock.js";
import { createStackProofReader } from "./stack-proof.js";
import { StackEventSchema, foldStack } from "./stack.js";
import { answeredByCandidate, normalizeGateOutcome } from "./outcome.js";
import { redactSecrets } from "./redact.js";

export interface JournalEvent {
  ts: string;
  event: string;
  taskId?: string;
  data: Record<string, unknown>;
}

/** Resume rows cannot replace the original engagement's test declaration. */
export function runStartTestEvidence(events: readonly JournalEvent[]): { intent: unknown; commands: unknown } {
  const start = events.find((row) => row.event === "run-start")?.data;
  return { intent: start?.testIntent, commands: start?.commands };
}

export type LimitSource = "run-start" | "resume" | "default" | "baseline" | "unknown";
export type GateLimit = { limitMs: number; limitSource: Exclude<LimitSource, "unknown"> };

export function recordedReviewLimit(events: readonly JournalEvent[]): GateLimit | { limitSource: "unknown" } {
  const session = [...events].reverse().find((row) => row.event === "run-start" || row.event === "run-resume");
  const policy = session?.data.effectivePolicy as { config?: { review?: { timeoutMs?: unknown } } } | undefined;
  const limitMs = policy?.config?.review?.timeoutMs;
  if (typeof limitMs !== "number" || !Number.isInteger(limitMs) || limitMs <= 0) return { limitSource: "unknown" };
  return { limitMs, limitSource: session?.event === "run-resume" ? "resume" : "run-start" };
}

export const GATE_RERUN_REASONS = [
  "subject changed", "inputs changed", "no usable verdict", "forced", "operator rerun", "worktree rebuilt",
] as const;
export type GateRerunReason = typeof GATE_RERUN_REASONS[number];

function gateRoundOutcome({ event, data }: JournalEvent): string | undefined {
  const gate = data.gate as GateName;
  if (!GATE_NAMES.includes(gate)) return;
  if (event === "gate-reused-verdict" || event === "gate-reused" || event === "gate-replayed") {
    return data.skipped === true ? `${gate} skipped` : `${gate} reused (identity)`;
  }
  if (event === "gate-waiver-carried") return `${gate} waived`;
  if ((event === "phase-start" || event === "gate-result") && GATE_RERUN_REASONS.includes(data.rerunReason as GateRerunReason)) {
    return `${gate} ran again (${data.rerunReason})`;
  }
}

/** One reading per gate in a retry battery. A later selected/full result can replace a screen,
 * and a closed battery leaves its declared but untouched gates unreached. */
export function gateRoundOutcomeLines(events: readonly JournalEvent[]): Map<string, string[]> {
  type Round = { planned: GateName[]; outcomes: Map<GateName, string>; closed: boolean };
  const byTask = new Map<string, Round[]>();
  const active = new Map<string, Round>();
  const open = (task: string, planned: GateName[]) => {
    const round: Round = { planned, outcomes: new Map(), closed: false };
    const rounds = byTask.get(task) ?? [];
    rounds.push(round);
    byTask.set(task, rounds);
    active.set(task, round);
    return round;
  };
  const close = (task: string) => {
    const round = active.get(task);
    if (round) round.closed = true;
    active.delete(task);
  };

  for (const row of events) {
    const { taskId, data, event } = row;
    if (["run-start", "run-end", "run-resume", "superseded"].includes(event)) {
      for (const task of active.keys()) close(task);
    }
    if (!taskId) continue;
    if (["task-human", "task-failed", "task-done", "task-dispatch", "merge"].includes(event)
      || (event === "phase-start" && ["gates", "worker", "merge"].includes(String(data.phase)))
      || (event === "review-infra-retry" && Array.isArray(data.rerunGates))) close(taskId);
    if (Array.isArray(data.rerunGates)) {
      open(taskId, data.rerunGates.filter((gate): gate is GateName => GATE_NAMES.includes(gate)));
      continue;
    }
    const gate = data.gate as GateName;
    if (!GATE_NAMES.includes(gate)) continue;
    const outcome = gateRoundOutcome(row);
    const round = active.get(taskId);
    if (outcome) {
      (round ?? open(taskId, [])).outcomes.set(gate, outcome);
    } else if (round?.planned.includes(gate) && event === "gate-result") {
      if (data.unseated === true || data.noEligibleReviewer === true || data.gateOwed === gate || data.judgeIndependent === false) {
        round.outcomes.set(gate, `${gate} unseated`);
      } else if (data.skipped === true && (data.noVerdict !== true || !round.outcomes.has(gate))) {
        round.outcomes.set(gate, `${gate} skipped`);
      }
    }
  }

  return new Map([...byTask].map(([task, rounds]) => [task, rounds.flatMap(round => {
    const outcomes = new Map(round.outcomes);
    if (round.closed) for (const gate of round.planned) {
      if (!outcomes.has(gate)) outcomes.set(gate, `${gate} unreached`);
    }
    return [...outcomes.values()].map(outcome => `${visibleControls(task)} ${outcome}`);
  })]));
}

export type TaskPhase = "worker" | "gates" | `gate:${GateName}` | "judge" | "review" | "merge";

export function phaseForGate(gate: GateName): TaskPhase {
  if (gate === "acceptance") return "judge";
  if (gate === "review") return "review";
  return `gate:${gate}`;
}

/** The pipe projects the same normalized gate outcome as the TTY rail. The selected-test field only
 * chooses the held outcome's operator noun after the accessor has classified it; it is not a second
 * verdict read. */
const journalGateDetail = (data: Record<string, unknown>): string | undefined => {
  if (typeof data.gate !== "string") return undefined;
  switch (normalizeGateOutcome(data).kind) {
    case "passed":
      return `${data.gate} passed`;
    case "failed":
      return `${data.gate} failed`;
    case "held":
      return Array.isArray(data.selectedTests) ? `${data.gate} selected-test screen` : `${data.gate} held`;
    default:
      return data.gate;
  }
};

export function formatJournalNarration({ event, taskId, data }: JournalEvent): string {
  const assignment = data.assignment as Record<string, unknown> | undefined;
  const direct = [data.summary, data.reason, data.error, data.step, data.action, data.lint, data.branch, data.from]
    .find((value) => typeof value === "string" || typeof value === "number");
  const detail = Array.isArray(data.done)
    ? `done ${data.done.length}, failed ${Array.isArray(data.failed) ? data.failed.length : 0}`
    : typeof data.gate === "string"
      ? event === "tip-verify-failed"
        ? `${data.gate} failed${typeof data.lastMergedTask === "string" ? ` after ${data.lastMergedTask}` : ""}`
        : event === "tip-verify"
          ? `${data.gate} passed${answeredByCandidate(data)}`
          : event === "gate-result"
            ? journalGateDetail(data)
            : `${data.gate}`
      : typeof data.code === "number" ? `exit ${data.code}`
        : typeof data.pid === "number" ? `pid ${data.pid}`
          : typeof data.baseRef === "string" ? `base ${data.baseRef.slice(0, 12)}`
            : direct === undefined
              ? typeof assignment?.adapter === "string" && typeof assignment.model === "string" ? `${assignment.adapter}:${assignment.model}` : undefined
              : String(direct);
  return [event, taskId, detail?.replace(/\s+/g, " ").slice(0, 120)].filter(Boolean).join(" — ");
}

// Phase 46 (RES-01/RES-02): per-task resume state derived from EXISTING journal events. A companion to
// the status replay (which is byte-untouched) — consumed by the daemon under resume:true (Phase 47) to
// re-seed execTask's loop-local attempt/tried/assignment state that otherwise dies with the process.
export interface ResumeState {
  attempts: number;
  tried: string[];
  lastAssignment?: Assignment;
  rerouteBan?: string;
  suspectChannels?: string[];
  // OBS-189: set by a task-approved{release:review-upheld} replay — the upheld reviewer's findings,
  // carried into the next dispatch as the retry brief so the fix attempt knows what to fix.
  upheldFeedback?: string;
  // OBS-1169: channels a bootstrap failover escalated away from WITHOUT launching them, keyed to the
  // recorded reason — kept apart from `tried` (the channels actually dispatched) and cleared only by
  // the release that clears `tried`, or by a later dispatch that really does try one.
  escalated?: Record<string, string>;
  // OBS-1169: the adapters those failovers escalated away from — held apart from channels so a
  // single-channel adapter's exclusion survives having no sibling to carry it.
  escalatedAdapters?: string[];
  // Adapters a consult reroute explicitly excluded. Kept apart from bootstrap exclusions: they bar
  // repair routing, never mark a bootstrap failure. Cleared by a fresh-budget release or by the
  // graph split that resets the verdict's retry ban.
  consultAdapters?: string[];
}

// T15: a gate result is reusable evidence, not operator authority. The daemon may reuse only the
// newest attempt's results and only while the task branch still carries the exact commit they name.
// `replaySatisfiedGates()` remains the separate OBS-130 authority fold for waiving a FAILED gate.
export interface CurrentAttemptGateReplay {
  commit: string;
  results: Map<GateName, boolean>;
}

// v1.71 OBS-119: run-wide channel exclusions derived from journal events — companion to
// replayResumeState(), consumed by the daemon on resume to re-seed demotedChannels.
export const CHANNEL_EXCLUSION_KINDS = ["dead-channel"] as const;
export type ChannelExclusionKind = (typeof CHANNEL_EXCLUSION_KINDS)[number];

// v1.24 OBS-18: explicit data on task-approved when the operator releases an attempt-cap park.
// Approve stamps this; replayResumeState resets both the attempt counter and tried seats for a fresh
// budget. Absent on pre-v1.24 events ⇒ inert (corpus outcome-identical).
export const ATTEMPT_CAP_RELEASE = "attempt-cap" as const;
// OBS-130: task-approved carries the exact failed gate the operator satisfied. The release tag keeps
// ordinary humanGate and attempt-cap approvals byte-compatible while making this authority explicit.
export const GATE_SATISFIED_RELEASE = "gate-satisfied" as const;
// OBS-189: the second human decision a review park needs. `approve` (gate-satisfied) accepts the diff
// the reviewer rejected; `approve --uphold` sides WITH the reviewer and funds one fixed worker attempt
// carrying the findings — a park costs an attempt, never a fresh run that re-executes green tasks.
export const REVIEW_UPHELD_RELEASE = "review-upheld" as const;
// OBS-203: the third decision a gate-fail park needs. Plain approve WAIVES the failed gate (and every
// gate before it — daemon.ts remainingGates), which is wrong when the gate failed against a stale task
// DECLARATION rather than a bad diff: amend the spec's files[], recompile, and the gate now passes
// honestly. This release runs the whole gate suite over the parked commit before any worker and
// marks no gate satisfied: green merges directly, red returns to the existing ladder with attempts
// and tried seats intact.
export const RECHECK_RELEASE = "recheck" as const;
// OBS-1178: the daemon's answer to a pending approval that no longer binds to the park it names. It
// enacts nothing and consumes the decision, so every fold reads the task as still parked.
export const APPROVAL_REFUSED = "approval-refused" as const;
// A withdrawal can change the hash of a released graph without changing its spec.
// Keep this compensation distinct from the graph-rehash that publishes a spec release.
export const SCOPE_REVERTED = "scope-reverted";

/** OBS-1178: the journal row a decision answers — its physical 1-based line plus its timestamp. */
export interface DecisionBinding { line: number; ts: string }

/** The token every surface prints and `approve --park` accepts: `<line>@<ts>`. */
export const bindingToken = (binding: DecisionBinding): string => `${binding.line}@${binding.ts}`;

export function parseBindingToken(token: string): DecisionBinding | undefined {
  const match = /^([1-9]\d*)@(\S+)$/u.exec(token);
  return match && Number.isSafeInteger(Number(match[1])) ? { line: Number(match[1]), ts: match[2]! } : undefined;
}

/** The binding a task-approved row recorded under `park` or `failure`, when well formed. */
export function recordedBinding(value: unknown): DecisionBinding | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { line, ts } = value as Record<string, unknown>;
  return typeof line === "number" && Number.isSafeInteger(line) && line > 0 && typeof ts === "string" ? { line, ts } : undefined;
}

/**
 * The newest failed gate before a park row — the gate a waive of that park would satisfy.
 * Queue row 225 (D-2111): a gate-fail park with no task-dispatch, gate-result (passing or failing) or
 * unvoided task-approved row of its task since its previous task-human — a resume's re-park at the same
 * review round cap — inherits that park's failed gate, the walk continuing past it. A task-approved row
 * an approval-refused row of the task voids before the newer park (its lines name it, or it names none)
 * does not end the walk; refusals are read here directly, never through foldDecisions (which calls this).
 */
export function failedGateBeforePark(events: readonly JournalEvent[], taskId: string, parkIndex: number): GateName | undefined {
  return failedGateRowBeforePark(events, taskId, parkIndex)?.gate;
}

/** A no-verdict review keeps the index of the park that recorded its proof, even through refusals. */
export function failedGateRowBeforePark(events: readonly JournalEvent[], taskId: string, parkIndex: number): { gate: GateName; index: number; proofPark?: number } | undefined {
  const refusal = recordedBinding(events[parkIndex]?.data.decisionRefusal);
  if (refusal) {
    const index = events.findIndex((event, at) => at < parkIndex && event.taskId === taskId
      && event.event === "task-human" && event.ts === refusal.ts && physicalLine(events, at) === refusal.line);
    if (index >= 0) return failedGateRowBeforePark(events, taskId, index);
  }
  let inherits = events[parkIndex]?.data.kind === "gate-fail";
  const infra = events[parkIndex]?.data.kind === "infra";
  // Row 413 (D-2187 add.69): a red recheck parked under onRed park names its FIRST red gate in declaration
  // order; the walk binds that gate's red row, never a later-declared gate journaled after it.
  let pinned = events[parkIndex]?.data.firstRedGate;
  let refused: Set<unknown> | "all" = new Set();
  const { ignored: refunded } = workerLaunchRefunds(events.slice(0, parkIndex), taskId);
  let crossedOwedRepair = false;
  let repairRefusal = false;
  let workerObserved = false;
  for (let i = parkIndex - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.taskId !== taskId) continue;
    if (refunded.has(event)) {
      if (event.event === "task-dispatch") {
        crossedOwedRepair = true;
        workerObserved = false;
      }
      continue;
    }
    if (event.event === "task-human") {
      // Only a gate-fail predecessor has a failed gate to hand down; any other kind ends the walk as today.
      if (!inherits || event.data.kind !== "gate-fail") return undefined;
      // The walk now reads the previous park's own span, under that park's own refusals.
      refused = new Set();
      pinned = event.data.firstRedGate;
      crossedOwedRepair = repairRefusal = workerObserved = false;
    } else if (event.event === APPROVAL_REFUSED) {
      if (refused !== "all") refused = Array.isArray(event.data.lines) ? new Set([...refused, ...event.data.lines]) : "all";
    } else if (event.event === "task-approved") {
      const upheldRed = crossedOwedRepair && event.data.release === REVIEW_UPHELD_RELEASE;
      if (!inherits || (!upheldRed && refused !== "all" && !refused.has(physicalLine(events, i)))) return undefined;
    } else if (inherits && event.event === "repair-route" && event.data.phase === "dispatch" && event.data.channel === null) {
      repairRefusal = true;
    } else if (repairRefusal && (event.event === "worker-launch" || event.event === "worker-result" || isHarvested(event))) {
      workerObserved = true;
    } else if (event.event === "task-dispatch") {
      if (!repairRefusal || workerObserved) return undefined;
      crossedOwedRepair = true;
    } else if (event.event === "gate-result") {
      if (typeof pinned === "string" && event.data.gate !== pinned) continue;
      if (event.data.pass === false && typeof event.data.gate === "string" && (GATE_NAMES as readonly string[]).includes(event.data.gate)) {
        return { gate: event.data.gate as GateName, index: i };
      }
      // Row 418 (D-2187 add.84): an infra park's no-verdict review row is that park's failed gate.
      if (infra && noVerdictReview(event.data)) return { gate: "review", index: i, proofPark: parkIndex };
      inherits = false; // a passing gate-result keeps the park's own span
    }
  }
  return undefined;
}

/** Row 418 (D-2187 add.84): a review row that produced no verdict — no pass field, skipped as infra. */
export const noVerdictReview = (data: Record<string, unknown>): boolean =>
  data.gate === "review" && data.noVerdict === true && data.pass === undefined;

// OBS-1178: every row read from a journal file remembers its PHYSICAL 1-based line, so a decision
// fold keys bindings and refusals by the line an operator's token names — never by a compacted index
// a blank or torn line would shift. Rows built in memory (tests, fixtures) fall back to index + 1.
const SOURCE_LINE = new WeakMap<object, number>();

/** The physical journal line of `events[i]` (see SOURCE_LINE). */
export const physicalLine = (events: readonly JournalEvent[], i: number): number => SOURCE_LINE.get(events[i]!) ?? i + 1;

/** A row parsed outside this module (a cockpit capture) names its own physical line to the decision fold. */
export const withPhysicalLine = <T extends JournalEvent>(row: T, line: number): T => { SOURCE_LINE.set(row, line); return row; };

/** OBS-1178: an approval neither enacted nor refused yet, and — when it may not be enacted — why. */
export interface OpenDecision { taskId: string; line: number; stale?: string }

const PREPARES_DECISIONS = new Set(["task-dispatch", "repair-dispatch", "resume-restore", "worktree-recreation"]);
const PLAIN_ENACTMENT = new Set([...PREPARES_DECISIONS, "worker-launch", "recheck-battery", "task-done"]);


type DecisionState = "pending" | "started" | "closed" | "stale" | "superseded" | "refused" | "removed";
interface DecisionLine {
  row: JournalEvent;
  index: number;
  action: PendingApprovalAction;
  state: DecisionState;
  stale?: string;
  inertBound?: boolean;
  previous?: { decision: DecisionLine; state: "pending" | "started" };
}
interface RepairFunding { row: JournalEvent; findings: string }

/**
 * The decision ledger uses physical lines. Enacted history remains effective after the
 * work it authorized closes. Only the latest pending decision can authorize more work.
 * Stale lines remain available to the refusal audit until the daemon answers them.
 */
export function foldDecisions(events: readonly JournalEvent[]) {
  const { ignored: refunded } = workerLaunchRefunds(events);
  const stoppedPreparations = new Set<JournalEvent>();
  for (const [at, row] of events.entries()) {
    if (!stoppedBeforeDispatch(events, row, at)) continue;
    // A restore can enact an approval on a gate-only path. When the engagement
    // stopped before dispatch, its preparation leaves the earlier binding open.
    for (let i = at - 1; i >= 0; i--) {
      const prior = events[i]!;
      if (startsEngagement(prior)) break;
      if (prior.taskId === row.taskId && PREPARES_DECISIONS.has(prior.event)) stoppedPreparations.add(prior);
    }
  }
  const lineOf = (i: number): number => physicalLine(events, i);
  const token = (i: number | undefined): string => i === undefined ? "none" : bindingToken({ line: lineOf(i), ts: String(events[i]!.ts) });
  const names = (binding: DecisionBinding, i: number | undefined): boolean => i !== undefined && lineOf(i) === binding.line && events[i]!.ts === binding.ts;
  const parks = new Map<string, number>();
  const failures = new Map<string, number>();
  const latest = new Map<string, DecisionLine>();
  const unanswered = new Map<string, Set<DecisionLine>>();
  const removed = new Set<string>();
  const effective = new Set<number>();
  const refused = new Set<number>();
  const lines = new Map<number, DecisionLine>();
  const lastWorkerTurn = new Map<string, number>();
  const revocableBatteries = new Map<string, DecisionLine>();
  const refusalTasks = new Set<string>();

  const judge = (taskId: string, decision: DecisionLine, allowLegacy: boolean): string | undefined => {
    const { row, index, state } = decision;
    if (state === "started" || decision.inertBound) return undefined;
    const park = parks.get(taskId);
    const failure = failures.get(taskId);
    const parkBinding = recordedBinding(row.data.park);
    const failureBinding = row.data.release === RECHECK_RELEASE ? recordedBinding(row.data.failure) : undefined;
    if (parkBinding) {
      if (!names(parkBinding, park)) return `bound to park ${bindingToken(parkBinding)} but the newest park is ${token(park)}`;
      if ((failure ?? -1) > park!) return `bound to park ${bindingToken(parkBinding)} but the task failed since, at ${token(failure)}`;
      if (row.data.release !== GATE_SATISFIED_RELEASE) return undefined;
      const gate = failedGateBeforePark(events, taskId, park!);
      return gate !== undefined && gate === row.data.gate ? undefined : `waive names gate ${String(row.data.gate ?? "none")} but park ${token(park)} failed ${gate ?? "no gate"}`;
    }
    if (failureBinding) {
      return names(failureBinding, failure) && (park ?? -1) < failure!
        ? undefined
        : `bound to failure ${bindingToken(failureBinding)} but the newest failure is ${token(failure)} and the newest park ${token(park)}`;
    }
    if (allowLegacy && Math.max(park ?? -1, failure ?? -1) < index) return undefined;
    return `an unbound decision names no park token (the newest park is ${token(park)}) — refusing an unbound release`;
  };

  const close = (taskId: string, decision: DecisionLine, state: DecisionState) => {
    decision.state = state;
    unanswered.get(taskId)?.delete(decision);
  };

  events.forEach((row, index) => {
    const taskId = row.taskId;
    if (!taskId || stoppedPreparations.has(row)) return;
    const event = row.event;
    const decision = latest.get(taskId);
    if (event === "task-approved") {
      if (row.data.amendment !== undefined && (row.data.deferred === true
        ? !deferredScopeAmendment(row)
        : (row.data.release === REVIEW_UPHELD_RELEASE || row.data.release === RECHECK_RELEASE) && !hasAdjacentScopeAudit(events, row))) return;
      const next: DecisionLine = { row, index, action: approvalAction(taskId, row), state: "pending" };
      lines.set(lineOf(index), next);
      if (removed.has(taskId)) {
        next.state = "removed";
        return;
      }
      const bound = recordedBinding(row.data.park) || row.data.release === RECHECK_RELEASE && recordedBinding(row.data.failure);
      const priorOwed = decision?.state === "started" ||
        decision?.state === "pending" && judge(taskId, decision, false) === undefined;
      // An unsound decision remains visible for the refusal audit. A legacy
      // unbound row can still enact when there is no sound decision to displace.
      if (bound || priorOwed) {
        const stale = judge(taskId, next, false);
        if (stale !== undefined) {
          next.stale = stale;
          next.state = "stale";
        } else if (next.action.authority === "inert") next.inertBound = true;
      }
      const own = unanswered.get(taskId) ?? new Set<DecisionLine>();
      own.add(next);
      unanswered.set(taskId, own);
      if (next.state === "stale" && priorOwed) return;

      revocableBatteries.delete(taskId);
      if (decision?.state === "pending" || decision?.state === "started") {
        decision.stale = judge(taskId, decision, false);
        if (decision.stale === undefined) {
          next.previous = { decision, state: decision.state };
          if (decision.state === "started") effective.add(lineOf(decision.index));
          close(taskId, decision, "superseded");
        } else {
          decision.state = "stale";
        }
      }
      latest.set(taskId, next);
      return;
    }
    if (removed.has(taskId)) return;
    if (event === TASK_REMOVED_EVENT) {
      for (const open of unanswered.get(taskId) ?? []) close(taskId, open, "removed");
      revocableBatteries.delete(taskId);
      removed.add(taskId);
      return;
    }
    if (event === APPROVAL_REFUSED) {
      refusalTasks.add(taskId);
      const named = Array.isArray(row.data.lines) ? new Set<unknown>(row.data.lines) : undefined;
      for (const open of unanswered.get(taskId) ?? []) {
        const line = lineOf(open.index);
        if (named !== undefined && !named.has(line)) continue;
        refused.add(line);
        close(taskId, open, "refused");
      }
      for (const line of named ?? []) {
        if (typeof line !== "number") continue;
        const approval = lines.get(line);
        if (approval?.row.taskId !== taskId) continue;
        const superseded = approval.state === "superseded";
        // A battery can measure a candidate and still refuse to fund a repair.
        const rollback = row.data.rollbackBattery === true && approval.row.data.release === RECHECK_RELEASE
          && (lastWorkerTurn.get(taskId) ?? -1) <= approval.index && effective.delete(line);
        if (superseded || rollback) {
          if (revocableBatteries.get(taskId) === approval) revocableBatteries.delete(taskId);
          effective.delete(line);
          refused.add(line);
          close(taskId, approval, "refused");
        }
      }
      if (decision?.state === "refused") {
        let previous = decision.previous;
        while (previous && (named === undefined || previous.decision.state === "refused")) {
          if (named === undefined) {
            const line = lineOf(previous.decision.index);
            refused.add(line);
            effective.delete(line);
            close(taskId, previous.decision, "refused");
          }
          previous = previous.decision.previous;
        }
        if (previous) {
          const restored = previous.decision;
          restored.state = previous.state;
          unanswered.get(taskId)?.add(restored);
          latest.set(taskId, restored);
        } else {
          latest.delete(taskId);
        }
      }
      return;
    }

    const prepares = PREPARES_DECISIONS.has(event);
    const isLaunch = event === "worker-launch";
    const launch = isLaunch && !refunded.has(row);
    const done = event === "task-done";
    const battery = event === "recheck-battery";
    if (launch || done) lastWorkerTurn.set(taskId, index);
    if (launch || done || event === "task-human") revocableBatteries.delete(taskId);
    // Settlement ends the engagement. A later refusal cannot reopen a
    // decision that was displaced while this engagement was still active.
    if (decision && (launch || done || event === "task-human" || battery)) decision.previous = undefined;

    let retainBinding = false;
    if (decision?.state === "pending" || decision?.state === "started") {
      const { action } = decision;
      const uphold = action.release === REVIEW_UPHELD_RELEASE;
      const recheck = action.authority === "battery";
      const waiver = decision.row.data.release === GATE_SATISFIED_RELEASE;
      if (done || event === "task-human" && decision.state === "started" && action.authority !== "inert") {
        if (action.authority !== "inert" && judge(taskId, decision, done) === undefined) effective.add(lineOf(decision.index));
        close(taskId, decision, "closed");
      } else if ((uphold || recheck) && (prepares || isLaunch && !launch)) {
        // Even a refunded reservation proves that work started. Only its spending
        // is rewound. Legacy upholds could first establish their binding at restore.
        const legacy = event === "task-dispatch" || isLaunch || event === "resume-restore" && uphold
          && decision.row.data.park === undefined && decision.row.data.failure === undefined;
        if (judge(taskId, decision, legacy) === undefined) decision.state = "started";
        retainBinding = true;
      } else if (!refunded.has(row)) {
        // Pre-binding journals could record a waiver followed by an ordinary
        // dispatch. Preserve that enacted risk in the historical ledger.
        const legacyWaiver = waiver && decision.row.data.park === undefined && PLAIN_ENACTMENT.has(event);
        const enacts = uphold ? launch
          : recheck ? launch || battery
          : waiver ? event === "worktree-recreation" || legacyWaiver
          : action.authority === "worker" && PLAIN_ENACTMENT.has(event);
        if (enacts) {
          const stale = judge(taskId, decision, true);
          if (stale === undefined) {
            effective.add(lineOf(decision.index));
            close(taskId, decision, "closed");
            if (recheck && battery) revocableBatteries.set(taskId, decision);
          } else {
            decision.state = "stale";
            decision.stale = stale;
          }
        } else if (waiver && (prepares || launch || battery)) {
          retainBinding = true;
        }
      }
    }
    if (done) {
      for (const open of unanswered.get(taskId) ?? []) close(taskId, open, "closed");
    }
    if (event === "task-human") parks.set(taskId, index);
    else if (event === "task-failed" && !stoppedBeforeDispatch(events, row, index)) failures.set(taskId, index);
    else if (done || !retainBinding && !refunded.has(row) && (prepares || launch || battery)) {
      parks.delete(taskId);
      failures.delete(taskId);
    }
  });

  const open: OpenDecision[] = [];
  const pending = new Map<string, DecisionLine>();
  const outstanding = new Set<string>();
  for (const [taskId, decisions] of unanswered) {
    for (const decision of decisions) {
      const stale = decision.stale ?? judge(taskId, decision, false);
      if (stale !== undefined) {
        decision.state = "stale";
        decision.stale = stale;
      } else {
        if (decision.action.authority !== "inert") effective.add(lineOf(decision.index));
        pending.set(taskId, decision);
      }
      if (latest.get(taskId) === decision || decision.index > (latest.get(taskId)?.index ?? -1)) outstanding.add(taskId);
      open.push({ taskId, line: lineOf(decision.index), ...(stale === undefined ? {} : { stale }) });
    }
  }
  const { repairs, upholdBriefs, cancelledUpholds } = replayRepairFunding(events, effective, refused, refusalTasks, pending, refunded);
  return { lines, effective, open, refused, removed, pending, outstanding, revocableBatteries, repairs, upholdBriefs, cancelledUpholds };
}

/** The physical lines of the task-approved rows whose effects may apply (see foldDecisions). */
export const effectiveDecisions = (events: readonly JournalEvent[]): Set<number> => foldDecisions(events).effective;

/** Older rechecks did not stamp their first repair with the approval line. Recover
 * that link only across a red battery, before any other funding or worker turn.
 * Routing and withdrawal must agree on the owner of the same physical row. */
export function repairApprovalLine(events: readonly JournalEvent[], index: number): number | undefined {
  const row = events[index];
  if (row?.event !== "repair-attempt" || !row.taskId) return undefined;
  const cap = row.data.capRepair as { approvalLine?: unknown } | undefined;
  const line = row.data.recheckApprovalLine ?? row.data.upholdApprovalLine ?? cap?.approvalLine;
  if (line !== undefined || cap || row.data.uphold === true) return typeof line === "number" ? line : undefined;
  let red = false;
  for (let i = index - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.taskId !== row.taskId) continue;
    if (e.event === "task-approved") return red && e.data.release === RECHECK_RELEASE && e.data.onRed !== "park"
      ? physicalLine(events, i) : undefined;
    if (e.event === "recheck-battery") {
      if (red || e.data.pass !== false) return undefined;
      red = true;
    }
    if (e.event === "task-human" || e.event === "task-failed" && !stoppedBeforeDispatch(events, e, i) || e.event === "task-done" || e.event === APPROVAL_REFUSED
      || e.event === "worker-launch" || e.event === "repair-attempt") return undefined;
  }
  return undefined;
}

/**
 * The journal as every decision reader must see it: omit ineffective approvals and
 * funding withdrawn with them. Keep the remaining rows and their physical lines.
 */
export function effectiveEvents(events: readonly JournalEvent[]): JournalEvent[] {
  return decisionEvents(events, "history");
}

/** A historical decision may have started before removal with its battery or dispatch still owed.
 * Pending work and unanswered-approval reporting only consult decisions for tasks that can still act. */
export function decisionEvents(events: readonly JournalEvent[], view: "history" | "current" | "unrefused" | "status"): JournalEvent[] {
  const { effective, refused, removed } = foldDecisions(events);
  // Pair refunds before projecting out any revoked reservations.
  const routed = view === "status" ? new Set(workerRoutingEvents(events)) : undefined;
  const refusedUpholds = new Set<string>();
  const revoked = new Set<string>();
  return events.filter((e, i) => {
    if (routed && !routed.has(e)) return false;
    if (e.taskId && e.event === "task-approved") {
      const line = physicalLine(events, i);
      if (effective.has(line) || refused.has(line)) {
        if (refused.has(line) && e.data.release === REVIEW_UPHELD_RELEASE) refusedUpholds.add(e.taskId);
        else refusedUpholds.delete(e.taskId);
        if (view === "status" && refused.has(line) && (e.data.release === REVIEW_UPHELD_RELEASE || e.data.release === RECHECK_RELEASE)
            && (recordedBinding(e.data.park) || recordedBinding(e.data.failure))) revoked.add(e.taskId);
        else revoked.delete(e.taskId);
      }
    }
    // The reservation still counts on the ladder. It cannot release the park in the
    // crash window after the refusal is durable but before the next task-human.
    if (e.taskId && revoked.has(e.taskId)) {
      if (e.event === "task-dispatch") return false;
      if (e.event === APPROVAL_REFUSED || e.event === "task-human"
          || e.event === "task-failed" && !stoppedBeforeDispatch(events, e, i)) revoked.delete(e.taskId);
    }
    if (e.event === "repair-attempt" && refused.size) {
      const line = repairApprovalLine(events, i);
      if (typeof line === "number") return !refused.has(line);
      // Older uphold funding named only the most recent approval of this task.
      if (e.taskId && e.data.uphold === true && refusedUpholds.has(e.taskId)) return false;
    }
    if (e.event !== "task-approved") return true;
    if ((view === "current" || view === "unrefused") && e.taskId && removed.has(e.taskId)) return false;
    const line = physicalLine(events, i);
    return view === "unrefused" ? !refused.has(line) : effective.has(line);
  });
}

/** Per task, the open decisions that may not be enacted now — what the daemon refuses before enactment. */
export interface StaleApprovals { reason: string; lines: number[] }

export function staleApprovals(events: readonly JournalEvent[]): Map<string, StaleApprovals> {
  const refused = new Map<string, StaleApprovals>();
  for (const { taskId, line, stale } of foldDecisions(events).open) {
    if (stale === undefined) continue;
    const prior = refused.get(taskId);
    refused.set(taskId, { reason: prior ? `${prior.reason}; #L${line} ${stale}` : `#L${line} ${stale}`, lines: [...(prior?.lines ?? []), line] });
  }
  return refused;
}

/**
 * Whether `decision` was given for `task`, as it is or as it was before people widened its files (`approve --files`, in `events`).
 * One that names no definition (`approve --definition`) is for the task as it is.
 */
export function decidedOn(decision: JournalEvent, task: Task | undefined, events: readonly JournalEvent[]): boolean {
  if (typeof decision.data.definition !== "string" || task === undefined) return true;
  let definition = scopeDefinitionHash(task);
  if (definition === decision.data.definition) return true;
  const effective = effectiveDecisions(events); // a refused grant widened nothing
  const given = events.indexOf(decision);
  for (let i = events.length - 1; i >= Math.max(given, 0) && definition !== decision.data.definition; i--) { // its own grant too
    const { taskId, data } = events[i]!;
    const hashes = taskId === task.id && effective.has(physicalLine(events, i)) ? (data.amendment as { taskHashes?: { from?: unknown; to?: unknown } } | undefined)?.taskHashes : undefined;
    if (hashes?.to === definition && typeof hashes.from === "string") definition = hashes.from;
  }
  return definition === decision.data.definition;
}

/** The kind of the park that `decision` answered; undefined when it names none. */
export function answeredKind(decision: JournalEvent, events: readonly JournalEvent[]): unknown {
  const park = recordedBinding(decision.data.park);
  return park && events.find((e, i) => physicalLine(events, i) === park.line)?.data.kind;
}

/**
 * The open decisions given for a task that `graph` holds another definition of: a resume that takes `graph` up refuses them. Not
 * the approval of a human gate the task no longer has: it starts with none, and a refusal would keep it parked for one.
 */
export function decisionsForAnotherTask(events: readonly JournalEvent[], graph: RunGraph): JournalEvent[] {
  const { open, lines } = foldDecisions(events);
  const tasks = new Map(graph.tasks.map((task) => [task.id, task]));
  const gateGone = (row: JournalEvent, task: Task | undefined): boolean => !task?.humanGate && answeredKind(row, events) === "human-gate";
  return open.flatMap(({ taskId, line }) => decidedOn(lines.get(line)!.row, tasks.get(taskId), events) || gateGone(lines.get(line)!.row, tasks.get(taskId)) ? [] : [forAnotherTask(taskId, line)]);
}

const forAnotherTask = (taskId: string, line: number): JournalEvent => ({
  ts: "", event: APPROVAL_REFUSED, taskId, data: { reason: `decision refused before enactment — #L${line} was given for this task before it changed`, lines: [line] },
});

/**
 * Those of them that grant files, where the graph shows it before it is planned: more than the files differ, or the files are none
 * that the task ever had in this run. The plan would ask for the granted files first.
 */
function grantsForAnotherTask(events: readonly JournalEvent[], graph: RunGraph): JournalEvent[] {
  const { open, lines, refused } = foldDecisions(events);
  const amendment = (row: JournalEvent) => ScopeAmendmentSchema.safeParse(row.data?.amendment).data; // a damaged row can lack its data
  return open.flatMap(({ taskId, line }) => {
    const { row } = lines.get(line)!;
    const given = typeof row.data.definition === "string" ? amendment(row)?.definition : undefined;
    const task = graph.tasks.find(({ id }) => id === taskId);
    if (given === undefined || !task) return [];
    const files = events.flatMap((e, i) => {
      const one = e.taskId === taskId && !refused.has(physicalLine(events, i)) ? amendment(e) : undefined; // a refused grant was another task's
      return one ? [one.beforeFiles, one.files] : [];
    });
    const same = taskDefinitionFingerprint(task) === given && files.some((list) => JSON.stringify(list) === JSON.stringify(task.files));
    return same ? [] : [forAnotherTask(taskId, line)];
  });
}

export interface PreservedRef {
  ref: string;
  diffCommand: string;
}

// OBS-738: one authority for every recovery surface. The ref is accepted only from the row that
// preservation itself writes; task-human prose, branch heads and commit history are deliberately
// absent from this fold. Keep every row in journal order — one task can be recreated more than once,
// and the terminal record owes the operator every resulting recovery handle, not merely the newest.
export function preservedRefsByTask(events: JournalEvent[]): Map<string, PreservedRef[]> {
  const byTask = new Map<string, PreservedRef[]>();
  for (const event of events) {
    if (event.event !== "worktree-preserved" || !event.taskId || typeof event.data.ref !== "string"
        || event.data.ref === "") continue;
    const ref = event.data.ref;
    byTask.set(event.taskId, [
      ...(byTask.get(event.taskId) ?? []),
      { ref, diffCommand: `git diff ${shq(`${ref}^!`)}` },
    ]);
  }
  return byTask;
}

// OBS-189: review rounds are scoped to the current ENGAGEMENT — the stretch since the newest operator
// approval for the task. A whole-journal count re-parks an upheld task before its funded attempt can
// dispatch (measured live on run-20260726-213539), making a fresh journal the only escape. A T15
// replayMeasurement re-observes an interrupted round and is audit evidence, not a newly funded round.
// OBS-1178: only an effective decision opens an engagement — a refused or unsound approval resets nothing.
// `rounds` narrows the decided rows AFTER the decision fold has read the whole journal (the daemon's
// decisive-round filter drops gate rows a park's failed gate is read from).
export function reviewRoundsSinceApproval(events: JournalEvent[], taskId: string, rounds: (decided: JournalEvent[]) => JournalEvent[] = (decided) => decided): number {
  let drawn = 0;
  for (const e of rounds(effectiveEvents(events))) {
    if (e.taskId !== taskId) continue;
    if (e.event === "task-approved") drawn = 0;
    else if (e.event === "gate-result" && e.data.gate === "review" && e.data.pass === false
             && e.data.replayMeasurement !== true) drawn++;
  }
  return drawn;
}

/** A refusal may have measured another review before restoring the original park. An
 * uphold names the restored verdict, even when a later measurement is still on file. */
export function upheldVerdictIndex(events: readonly JournalEvent[], approval: JournalEvent): number | undefined {
  const binding = recordedBinding(approval.data.park);
  if (!binding || !approval.taskId) return undefined;
  const park = events.findIndex((row, i) => row.taskId === approval.taskId && row.event === "task-human"
    && row.ts === binding.ts && physicalLine(events, i) === binding.line);
  const verdict = park < 0 ? undefined : failedGateRowBeforePark(events, approval.taskId, park);
  return verdict?.gate === "review" ? verdict.index : undefined;
}

// OBS-189/OBS-254: the uphold brief is the operator's funded decision, not attempt state. ONE fold,
// two consumers — replayResumeState seeds it, and the daemon re-derives it from the journal at
// prompt-build time so no reset of attempt/channel state can take the findings with it (OBS-254 deleted
// the whole resume entry and dispatched a funded attempt with an empty "fix these specifically" heading).
export function upheldFeedbackByTask(events: JournalEvent[]): Map<string, string> {
  const upheld = new Map<string, string>();
  const lastReviewFail = new Map<string, string>(); // newest failed review details per task
  for (const e of events) {
    if (!e.taskId) continue;
    if (e.event === "gate-result" && e.data.gate === "review" && e.data.pass === false
        && typeof e.data.details === "string") {
      lastReviewFail.set(e.taskId, e.data.details);
    } else if (e.event === "gate-result" && e.data.gate === "review" && e.data.pass === true
               && e.data.skipped !== true) {
      // A later review pass settles the upheld finding. Retire both the active brief and the failed
      // verdict it came from so a still-later approval cannot resurrect already-settled feedback.
      upheld.delete(e.taskId);
      lastReviewFail.delete(e.taskId);
    } else if (e.event === "task-approved") {
      // any later approval supersedes: a plain accept-the-diff approval retires the uphold brief.
      if (e.data.release === REVIEW_UPHELD_RELEASE) {
        const index = upheldVerdictIndex(events, e);
        const details = index === undefined ? lastReviewFail.get(e.taskId) : events[index]!.data.details;
        if (typeof details === "string" && details) upheld.set(e.taskId, details);
        else upheld.delete(e.taskId);
      } else {
        upheld.delete(e.taskId);
      }
    }
  }
  return upheld;
}

/** A restore announces upheld feedback while its decision still owes a repair brief. */
export function restoresUpheldFeedback(decided: JournalEvent[], taskId: string): boolean {
  // The caller supplies the effective prefix immediately before the restore.
  // Include the restore boundary so older upholds can establish their binding there.
  const fold = foldDecisions([...decided, { event: "resume-restore", taskId, ts: "", data: {} }]);
  return fold.pending.get(taskId)?.action.release === REVIEW_UPHELD_RELEASE
    && !fold.cancelledUpholds.has(taskId) && upheldFeedbackByTask(decided).has(taskId);
}

// v1.85 T3 (ruling R4 identity): one blocking finding, identified by CLASS + canonical PATH + stable
// SYMBOL. Line numbers are evidence, never identity — the same defect one line lower is the same
// finding. `note` keeps the reviewer's/judge's own bytes so the structure is additive, never lossy.
// A deferred review's rationale is verdict context, not identity: keeping it in its own field lets a
// reviewer revise the explanation without minting a second outstanding concern.
export interface StructuredFinding {
  class: string;
  path: string;
  symbol: string;
  note: string;
  rationale?: string;
  fingerprint: string;
  /** Closed list of spellings actually observed on this chain, including the current one. */
  observedFingerprints?: string[];
  /** Prior id validated against the reviewer's reraised list by the review gate. */
  reraisedFrom?: string;
  /** OBS-1195: an anchor's explicitly named parent chain; it retires when that chain is resolved. */
  boundTo?: string;
  /** Resolved definition AND defect identity; bare symbol spelling is never lineage. */
  codeIdentity?: { definition: string; defect: string };
}

const CONSULT_ACTIONS = ["retry", "reroute", "decompose", "human"] as const;
export type ConsultGuidanceAction = (typeof CONSULT_ACTIONS)[number];

export interface ConsultGuidanceCarry {
  action: ConsultGuidanceAction;
  reason?: string;
  guidance?: string;
}

const consultAction = (action: unknown): ConsultGuidanceAction | undefined =>
  typeof action === "string" && (CONSULT_ACTIONS as readonly string[]).includes(action)
    ? action as ConsultGuidanceAction
    : undefined;

/**
 * The newest structured consult prescription still open for this task. A consult park is only a
 * pause: graph-changed revival can dispatch a fresh worker without a live `applyVerdict()` frame, so
 * prompt-build re-derives the worker-facing bullets from the journal. Notes are deliberately excluded:
 * they are audit prose, and OBS-37a says workers get only structured reason/guidance rendered by
 * `renderRetryGuidance()`.
 */
export function outstandingConsultGuidance(events: JournalEvent[], taskId: string): ConsultGuidanceCarry | undefined {
  let carry: ConsultGuidanceCarry | undefined;
  for (const e of events) {
    if (e.taskId !== taskId) continue;
    if (e.event === "consult-verdict") {
      const action = consultAction(e.data.action);
      const reason = typeof e.data.reason === "string" && e.data.reason.trim() ? e.data.reason : undefined;
      const guidance = typeof e.data.guidance === "string" && e.data.guidance.trim() ? e.data.guidance : undefined;
      carry = action && (reason || guidance)
        ? {
            action,
            ...(reason ? { reason } : {}),
            ...(guidance ? { guidance } : {}),
          }
        : undefined;
    } else if (e.event === "task-done" || e.event === "merge") {
      carry = undefined;
    }
  }
  return carry;
}

// Reserved for a finding whose OWN evidence names no path. Reporting a blank path a reader would take
// for a resolved one is the silent-lie shape the gates exist to refuse, so the field says so outright.
export const UNIDENTIFIED = "<unidentified>";

const ANCHORED_RE = /^- (\S+?):(\d+) — (.*)$/;        // "## Anchored review" rows (llm.ts)
const REVIEW_ROW_START_RE = /^- \[([^\]\r\n]+)\] /gm; // "- [material] …" (review.ts)
const JUDGE_ROW_RE = /^✗ ([\w.-]+): (.*)$/;            // "✗ c1: …" (acceptance.ts) — id, then reason
const PATH_RE = /\b((?:[\w.@~+-]+\/)+[\w.@~+-]+\.\w{1,6})\b/;
const LINE_REF_RE = /(:\d+(?::\d+)?\b)|(\bline \d+\b)/gi;
const REVIEW_RATIONALE_SEPARATOR = " — rationale: ";

// ponytail: repo-relative tail from the first known top-level directory — enough to make an absolute
// worktree path and its repo-relative twin the same identity. Widen the marker list if a run ever
// names findings outside these roots.
function canonicalPath(raw: string): string {
  const cleaned = raw.replace(/^["'`(]+/, "").replace(/["'`),.]+$/, "").replace(/^\.\//, "");
  const m = /(?:^|\/)((?:src|tests|scripts|docs|fixtures|specs|schema|skills|assets)\/.+)$/.exec(cleaned);
  return m ? m[1]! : cleaned;
}

// The code identity a finding names, if it names one: a backticked identifier, then a call/member
// expression. Line references are stripped first so no identity can carry one. "" means the prose
// named no symbol — the caller decides what stands in, rather than this guessing from prose.
function identifierIn(note: string): string {
  const text = note.replace(LINE_REF_RE, " ");
  const ticked = /`([^`]{1,80})`/.exec(text);
  if (ticked) return ticked[1]!.trim();
  // no whitespace before the paren: "the brief (see …)" is prose, not a call expression, and a prose
  // word standing in for a symbol is the guessing this function exists to refuse.
  const call = /\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\(/.exec(text);
  return call ? call[1]! : "";
}

// The SYMBOL of last resort. R4 admits "stable symbol/test title" — a finding whose prose names no
// code identity still has one stable identity of its own: its own words, with the volatile tokens
// swept out so line/path churn cannot mint a new symbol for the same finding. It is the reviewer's
// own bytes, never a guess, and it can never fuse two different findings into one.
// OBS-1013 add.3: the words are BOUNDED — the first sentence, or a short hash when even that is long.
// A whole-note symbol made a 600-byte fingerprint no reviewer could echo, so a real closure read as
// malformed and bought a worker. A sentence a reviewer can copy is the identity; the hash is the fallback.
const SYMBOL_SENTENCE_CAP = 160;
export function boundedSymbol(note: string): string {
  const words = normalizeGateFailure(note);
  if (!words) return "";
  const sentence = words.split(/(?<=[.!?])\s+|\n/)[0]!.trim();
  return sentence.length <= SYMBOL_SENTENCE_CAP ? sentence : createHash("sha256").update(words).digest("hex").slice(0, 12);
}

function toFinding(cls: string, note: string, path: string, symbol: string, rationale?: string): StructuredFinding {
  const p = path || UNIDENTIFIED;
  const s = symbol || boundedSymbol(note) || UNIDENTIFIED;
  return {
    class: cls, path: p, symbol: s, note,
    ...(rationale !== undefined ? { rationale } : {}),
    fingerprint: `${cls}|${p}|${s}`,
  };
}

interface ReviewDetailFinding {
  label: string;
  note: string;
  rationale?: string;
}

/**
 * Decode review.ts's row rendering without treating physical lines as findings. A review finding's
 * note and rationale are JSON strings before rendering and may therefore contain newlines; the next
 * typed row (or the anchored-review block) is the record boundary. The fixed rationale separator is
 * removed before identity is computed, so changing only why a concern was accepted re-seats it.
 */
function reviewDetailFindings(details: string): ReviewDetailFinding[] {
  const anchoredAt = details.indexOf("\n\n## Anchored review");
  let prose = anchoredAt === -1 ? details : details.slice(0, anchoredAt);
  const inconsistencyAt = prose.search(/\nreview (?:finding|verdict) inconsistent:/);
  if (inconsistencyAt !== -1) prose = prose.slice(0, inconsistencyAt);
  const starts = [...prose.matchAll(REVIEW_ROW_START_RE)];
  return starts.map((start, i) => {
    const contentStart = start.index! + start[0].length;
    const contentEnd = starts[i + 1]?.index ?? prose.length;
    let content = prose.slice(contentStart, contentEnd);
    // The newline before the next typed row is framing, while every earlier newline belongs to the
    // reviewer's field. At EOF/anchored-review there is no framing newline to remove.
    if (starts[i + 1] && content.endsWith("\n")) content = content.slice(0, -1);
    const deferred = String(start[1]).startsWith("deferred/");
    const separatorAt = deferred ? content.indexOf(REVIEW_RATIONALE_SEPARATOR) : -1;
    return separatorAt === -1
      ? { label: start[1]!, note: content }
      : {
          label: start[1]!,
          note: content.slice(0, separatorAt),
          rationale: content.slice(separatorAt + REVIEW_RATIONALE_SEPARATOR.length),
        };
  });
}

/**
 * Structured findings for a BLOCKING review/judge gate result, parsed from the details the gate
 * already writes (D-03: no gate-module change, so an older gate's prose degrades to one unclassified
 * finding rather than to none). Never empty for a blocking result — a finding the journal cannot
 * classify is still a finding the next retry must not lose.
 *
 * Rule: a finding's path is its verdict row's own evidence path. An inline path and an anchored row's
 * path therefore resolve; a different anchor or the task's declared scope never substitutes for a
 * pathless finding. That row fails closed as UNIDENTIFIED instead of manufacturing an R4 identity.
 * A symbol the row's own prose does not name falls back to the criterion id, then to the row's own
 * normalized words (see toFinding).
 */
export function structuredFindings(gate: string, details: string, _scopeFiles: string[] = []): StructuredFinding[] {
  const lines = details.split("\n");
  const rows: StructuredFinding[] = [];
  const push = (cls: string, note: string, ownPath: string, fallbackSymbol = "", rationale?: string) => {
    const own = canonicalPath(ownPath || PATH_RE.exec(note)?.[1] || "");
    const sym = identifierIn(note) || fallbackSymbol;
    rows.push(toFinding(cls, note, own, sym, rationale));
  };
  if (gate === "review") {
    for (const finding of reviewDetailFindings(details)) {
      push(`review:${finding.label}`, finding.note, "", "", finding.rationale);
    }
  }
  for (const line of lines) {
    const a = ANCHORED_RE.exec(line);
    if (a) { push(`${gate}:anchored`, a[3]!, a[1]!); continue; }
    if (gate === "acceptance") {
      const j = JUDGE_ROW_RE.exec(line);
      // the criterion id IS a stable symbol for an unmet acceptance criterion — the same criterion is
      // the same finding however the judge rephrases its reason — so it backs the prose-derived one.
      if (j) { push("acceptance:unmet", j[2]!, "", j[1]!); continue; }
    }
  }
  if (rows.length === 0) {
    const head = lines.map((l) => l.trim()).find(Boolean) ?? "";
    push(`${gate}:unclassified`, head, "");
  }
  return rows;
}

// v2.1.5 T2: the reviewer's DEFERRAL channel, kept structured. `classifyReviewFindings`
// (gates/review.ts) renders a deferred finding as `- [deferred/<severity>] <note> — rationale: …`.
// The parser above preserves multiline fields and separates rationale from identity; an older journal
// whose row holds only prose still degrades through the same parse rather than to nothing. A deferred
// finding is a concern the reviewer SAW and chose not to block on; it is not a concern that was fixed.
const DEFERRED_CLASS_RE = /^review:deferred\b/;

export function isDeferredFinding(finding: StructuredFinding): boolean {
  return DEFERRED_CLASS_RE.test(finding.class);
}

/**
 * The findings a PASSING review DEFERRED — the rows a blocking-only projection drops on the floor.
 * A passing review's details are prose; without this the deferral has no identity a later round can
 * match, and every structured reader of the journal is blind to a defect the reviewer itself named.
 */
export function deferredReviewFindings(details: string): StructuredFinding[] {
  return structuredFindings("review", details).filter(isDeferredFinding);
}

/** The exact review.ts details fragment represented by a structured review finding. */
export function renderStructuredReviewFinding(finding: StructuredFinding): string {
  const label = finding.class.startsWith("review:") ? finding.class.slice("review:".length) : finding.class;
  const rationale = finding.rationale === undefined ? "" : `${REVIEW_RATIONALE_SEPARATOR}${finding.rationale}`;
  return `- [${label}] ${finding.note}${rationale}`;
}

// OBS-543/OBS-549: the shared, schema-free cross-run facts. They remain journal information — never
// graph status and never a gate predicate. `taskContentDigest` is intentionally repeated on each fact
// instead of adding a graph schema field or sidecar: it is the identity of the evidence, not task state.
export interface PriorRunJournal {
  runId: string;
  events: JournalEvent[];
}

export interface PriorFindingEvidence {
  runId: string;
  taskId: string;
  gate: "acceptance" | "review";
  taskContentDigest: string;
  finding: StructuredFinding;
}

export interface PriorMergeEvidence {
  runId: string;
  taskId: string;
  commit: string;
  taskContentDigest: string;
}

export interface PriorRunEvidence {
  findings: PriorFindingEvidence[];
  merges: PriorMergeEvidence[];
}

const findingRows = (event: JournalEvent, gate: "acceptance" | "review"): StructuredFinding[] => {
  if (Array.isArray(event.data.findings)) {
    const rows = event.data.findings.filter((finding): finding is StructuredFinding => {
      if (finding === null || typeof finding !== "object") return false;
      const row = finding as Record<string, unknown>;
      return typeof row.class === "string" && typeof row.path === "string"
        && typeof row.symbol === "string" && typeof row.note === "string"
        && (row.rationale === undefined || typeof row.rationale === "string")
        && typeof row.fingerprint === "string";
    });
    if (rows.length > 0) return rows;
  }
  // Compatibility for hand-written/additive journals: the daemon always emits `findings`, but a
  // digest-bound blocking row still has truthful evidence in details and must not vanish because its
  // optional structured projection was lost. Missing DIGEST remains fail-closed below.
  return typeof event.data.details === "string" ? structuredFindings(gate, event.data.details) : [];
};

/**
 * Pure chronological fold over already-bounded journals. Its retirement set is deliberately closed:
 * task completion or any ordinary approval retires prior findings; review-upheld retains them. A
 * dispatch failure, a later run-start, a pass, or a merge is inert. Completion is digest-scoped, so
 * proof for one version of a task cannot clear evidence for another version that reused the id.
 */
export function foldPriorEvidence(runs: readonly PriorRunJournal[]): PriorRunEvidence {
  const unresolved = new Map<string, PriorFindingEvidence>();
  const merges: PriorMergeEvidence[] = [];
  const clearTask = (taskId: string, digest?: string) => {
    for (const [key, evidence] of unresolved) {
      if (evidence.taskId === taskId && (digest === undefined || evidence.taskContentDigest === digest)) {
        unresolved.delete(key);
      }
    }
  };

  for (const run of runs) {
    // task-done immediately precedes merge in daemon journals. This per-run association lets the
    // existing merge row stay byte-compatible while the stamped completion supplies its task identity.
    const completedDigest = new Map<string, string>();
    for (const event of run.events) {
      const taskId = event.taskId;
      if (!taskId) continue;
      if (event.event === "task-approved") {
        if (event.data.release !== REVIEW_UPHELD_RELEASE) clearTask(taskId);
        continue;
      }
      if (event.event === "task-done") {
        const digest = event.data.taskContentDigest;
        if (typeof digest === "string") {
          clearTask(taskId, digest);
          completedDigest.set(taskId, digest);
        } else {
          completedDigest.delete(taskId);
        }
        continue;
      }
      if (event.event === "merge") {
        const digest = completedDigest.get(taskId);
        const commit = event.data.commit;
        if (digest && typeof commit === "string" && /^[0-9a-f]{40}$/i.test(commit)) {
          merges.push({ runId: run.runId, taskId, commit, taskContentDigest: digest });
        }
        continue;
      }
      const gate = event.data.gate;
      const digest = event.data.taskContentDigest;
      if (event.event !== "gate-result" || event.data.pass !== false || event.data.skipped === true
          || (gate !== "acceptance" && gate !== "review") || typeof digest !== "string") continue;
      for (const finding of findingRows(event, gate)) {
        const evidence: PriorFindingEvidence = {
          runId: run.runId, taskId, gate, taskContentDigest: digest, finding,
        };
        unresolved.set(`${taskId}\0${digest}\0${finding.fingerprint}`, evidence);
      }
    }
  }
  return { findings: [...unresolved.values()], merges };
}

/** One rendering shared verbatim by compile diagnostics and the fresh worker's feedback seam. */
export function formatPriorFindingEvidence(evidence: PriorFindingEvidence): string {
  return `Prior-run EVIDENCE (not a verdict) from ${evidence.runId} ${evidence.gate}: ${evidence.finding.note}`;
}

// v1.85 T3: volatile tokens carry no information about WHY a gate failed — ~663m across 5 runs went to
// re-dispatching against failures that differed only in these. Every rule below erases a token PROVEN
// to be a diagnostic location or a clock reading; nothing erases a value the failure asserts ABOUT.
// Ordered: styling, then timestamps (they contain colon-digits), then paths (they end before a :line),
// then line refs, durations, long hex.
const VOLATILE_TOKENS: Array<[RegExp, string]> = [
  [/\u001b\[[0-9;]*[a-zA-Z]/g, ""],                                            // ANSI styling
  [/\b\d{4}-\d{2}-\d{2}[T ][\d:]+(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<ts>"], // timestamps
  [/\brun-\d{8}-\d{6}(?:-\d{16})?\b/g, "<run>"],                              // run identifiers
  [/\b0x[0-9a-fA-F]+\b/g, "<addr>"],                                            // memory addresses
  // An absolute path INTO the repo keeps its repo-relative tail — that tail IS identity (a defect in
  // daemon.ts is not a defect in journal.ts); only the machine/worktree prefix ahead of it is volatile.
  [/\/(?:[\w.@~+%-]+\/)*((?:src|tests|scripts|docs|fixtures|specs|schema|skills|assets)\/[\w.@~+%/-]+)/g, "<path>/$1"],
  // v1.88 T3: a mkdtemp directory name is a chosen prefix plus six characters the RUNTIME generates,
  // and the final-segment rule below keeps the whole name as identity — so a failure that NAMES the
  // temp directory carried its random suffix through, two dispatches of one defect fingerprinted
  // apart, and gate-fingerprint-cap was unreachable (v1.87 T5 re-ran six times where the cap would
  // have parked it at two). Only the generated suffix is volatile; the chosen prefix is identity —
  // a tickmarkr-llm- failure is not a tickmarkr-eval- one and must not spend its retry budget.
  // Gated three ways, because a false cap bans a legitimate retry while a missed cap costs one round:
  // on a tmp ROOT (mkdtemp writes under os.tmpdir()), on the separator that ends the chosen prefix
  // (it is what tells us where the prefix stops), and on the suffix carrying an uppercase or a digit
  // so an ordinary six-letter word — /tmp/tickmarkr-worker-output — stays identity.
  [/(\/(?:private\/)?(?:tmp|var\/folders)\/(?:[\w.@~+%-]+\/)*?[\w.@~+%-]*[-_])(?=[A-Za-z0-9]*[A-Z0-9])[A-Za-z0-9]{6}(?![\w.@~+%-])/g, "$1<tmp>"],
  // Rule: an absolute diagnostic path's machine/worktree prefix is volatile, but its named file is
  // identity. Therefore paths outside the repo-marker set keep their final segment: two machines
  // naming parse.js normalize together, while parse.js and render.js can never spend one another's
  // retry budget. A path-shaped VALUE ("/api/v1/users") is rooted nowhere real and survives.
  [/\/(?:tmp|private|var|Users|home|opt|workspace|w)(?:\/[\w.@~+%-]+)*\/([\w.@~+%-]+)\/?/g, "<path>/$1"],
  // A line[:col] ref counts as one only when it hangs off a file-ish token (a dot or a slash in it):
  // R4 says the line number is evidence, not identity. "exit 1" and "expected 3" are neither.
  [/([\w.@~+%-]*[./][\w.@~+%-]*):\d+(?::\d+)?\b/g, "$1:<line>"],
  [/:::\d+\b/g, ":::<port>"],                                                 // `listen EADDRINUSE: address already in use :::48231`
  [/\bline \d+\b/gi, "line <line>"],
  [/\b\d+(?:[.,]\d+)?\s?(?:ms|µs|us|ns|s|sec|secs|m|min|mins|h|hrs)\b/g, "<dur>"], // durations
  [/\b[0-9a-f]{12,40}\b/g, "<hex>"],                                            // sha / worktree ids
];

// Rule: a quoted span is protected IFF it is assertion payload. Quoting alone is ordinary diagnostic
// rendering, so paths/timestamps inside ENOENT and worker messages still normalize. A value introduced
// by an assertion cue is payload whether quoted or bare: `expected /tmp/actual-a to be /tmp/want-a`
// must not collapse with an assertion about actual-b.
//
// The asymmetry is deliberate: a missed cap costs one extra round, a false cap bans a legitimate retry.
const ASSERTION_CUE = "expected|received|actual|got|to be|to equal|to match|to contain|instead of|but was|but got|but received";
const PAYLOAD_SPAN = new RegExp(
  `(?<=\\b(?:${ASSERTION_CUE})[:=]?[ \\t])(?:'[^'\\n]*'|"[^"\\n]*"|\`[^\`\\n]*\`|[^\\s,;)]+)`,
  "gi",
);

const eraseVolatile = (text: string) =>
  VOLATILE_TOKENS.reduce((out, [re, replacement]) => out.replace(re, replacement), text);

// Whitespace RUNS are rendering, so they collapse — but only outside a payload, exactly like every
// other rule here. Inside one it is part of what the failure asserts: `expected "a  b"` and
// `expected "a b"` are two different assertions, and collapsing the joined string erased that
// difference and banned a retry that was never redundant. Newlines survive (payload spans cannot
// cross one) and the line-wise trim below finishes the job.
const collapseRuns = (text: string) => text.replace(/[^\S\n]+/g, " ");

// v1.85 T34: the runner's TALLY moves with the base, not with the defect. When another task merges
// ahead and adds test files, vitest re-counts the suite — `192 passed (197)` becomes `193 passed
// (198)` — while the FAIL headlines name the same defect in the same order, so a substantively
// identical gate failure re-fingerprinted and gate-fingerprint-cap never counted the repeat
// (measured on T21 in run-20260805-164546: details at 17:33:02 and 18:11:01 differ only so).
//
// Why provenance AND shape, and why not digits as a class: a blanket \d+ collapse also erases counts
// that ARE identity — the failed-assertion count, the failing-suite count, an exit status, an error
// code — and the rule above governs: a missed cap costs one extra round, a false cap bans a
// legitimate retry. So the mask is gated on PROVENANCE first: only lines inside the `failing tests:`
// block baseline.ts:209-219 emits (up to its blank-line/`new failure fingerprints` boundary) are
// eligible, which keeps review prose, quoted diffs and assertion payloads structurally unreachable —
// and that block's own `FAIL … > test name` headlines are excluded by SHAPE: only a line that starts
// with the runner's own `Tests`/`Test Files` summary token is a tally line.
//
// Masked tally FIELDS, exactly: the passed count, the skipped and todo counts, and the derived
// parenthesized total immediately following the tally sequence. Deliberately KEPT (a reader uses
// each of them to tell two failures apart): every `N failed` count on the line (which suites and how
// many assertions actually broke — the defect's identity), everything after the derived total (an
// appended `| exit 1`, an appended `(404)` code), and every other number anywhere.
const RUNNER_TALLY_LINE =
  /^([ \t]*(?:Test Files|Tests)[ \t]+)((?:\d+ (?:failed|passed|skipped|todo)[ \t]*\|[ \t]*)*\d+ (?:failed|passed|skipped|todo))([ \t]*\(\d+\))?(.*)$/;
const TALLY_MOVED_FIELD = /\d+ (?=passed|skipped|todo)/g;

const maskTallyLine = (line: string): string => {
  const m = RUNNER_TALLY_LINE.exec(line);
  if (!m) return line;
  const fields = m[2]!.replace(TALLY_MOVED_FIELD, "#");
  const total = (m[3] ?? "").replace(/\d+/, "#");
  return m[1]! + fields + total + m[4]!;
};

// Computed on the FULL details text BEFORE any payload split: every recorded tally-bearing detail
// carries the `failing tests:` header, so gating on it closes the false-line-start axis (the mask
// never sees a slice boundary) and the wrong-provenance axis in one place.
const maskRunnerTallies = (text: string): string => {
  let inBlock = false;
  return text
    .split("\n")
    .map((line) => {
      if (!inBlock) {
        if (line.trim() === "failing tests:") inBlock = true;
        return line;
      }
      if (line.trim() === "" || line.startsWith("new failure fingerprints")) {
        inBlock = false;
        return line;
      }
      return maskTallyLine(line);
    })
    .join("\n");
};

/** Normalized identity of a gate failure: the same defect, seen twice, normalizes to the same bytes. */
export function normalizeGateFailure(details: string): string {
  const masked = maskRunnerTallies(details);
  let out = "";
  let last = 0;
  for (const m of masked.matchAll(PAYLOAD_SPAN)) {
    out += collapseRuns(eraseVolatile(masked.slice(last, m.index))) + m[0];
    last = m.index + m[0].length;
  }
  out += collapseRuns(eraseVolatile(masked.slice(last)));
  return out.split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
}

// Two normalized-identical failures of one gate on one task buy no more rounds (the ladder cannot fix
// what it already re-ran verbatim). Engagement-scoped exactly like reviewRoundsSinceApproval: an
// operator approval is a new engagement, and nothing else resets the count. Resume re-measurements
// are excluded because the interrupted attempt already bought the result they confirm.
export const GATE_FINGERPRINT_CAP = 2;

/** The invocation a gate row's receipt names — the identity of the execution that observed it. */
export const receiptOrigin = (data: Record<string, unknown>): string | undefined => {
  const receipt = data.evidenceReceipt ?? (Array.isArray(data.evidenceReceipts) ? data.evidenceReceipts[0] : undefined);
  const id = receipt && typeof receipt === "object" ? (receipt as { invocationId?: unknown }).invocationId : undefined;
  return typeof id === "string" && id ? `invocation:${id}` : undefined;
};

// OBS-1106 residual: occurrences are independent OBSERVATIONS, not rows. A journal replay
// (`replayedFromAttempt`) and a verdict-cache hit (`reused`) re-state a measurement another row
// already bought, so each resolves to that row's origin — its receipt's invocation when it carries
// one, else the attempt (replay) or the newest observation on the same subject (cache) — and one
// observation counts once however many copies the ledger holds, across resume. Only a fresh
// execution mints a new origin.
export function identicalGateFailures(events: JournalEvent[], taskId: string, gate: string, normalized: string): number {
  const counted = new Set<string>();
  const byAttempt = new Map<number, string>();
  const bySubject = new Map<string, string>();
  let daemonKilled = false;
  workerRoutingEvents(effectiveEvents(events), taskId).forEach((e, i) => {
    // Row 364; D-2185 add.19: only the recorded live fact excludes an interrupted edit's dirty refusal.
    // Pre-upgrade rows have no fact and stay chargeable, including across replay.
    if (e.event === "task-dispatch") { daemonKilled = false; return; }
    if (e.event === "worker-result") {
      daemonKilled = e.data.daemonKilled === true;
      return;
    }
    if (e.event === "task-approved") { counted.clear(); return; }
    if (e.event !== "gate-result" || e.data.gate !== gate) return;
    const commit = typeof e.data.commit === "string" ? e.data.commit : undefined;
    const origin = typeof e.data.replayedFromAttempt === "number"
      ? byAttempt.get(e.data.replayedFromAttempt) ?? receiptOrigin(e.data) ?? `attempt:${e.data.replayedFromAttempt}`
      : e.data.reused === true
        ? receiptOrigin(e.data) ?? (commit ? bySubject.get(commit) : undefined) ?? `reused:${commit ?? i}`
        : receiptOrigin(e.data) ?? `row:${i}`;
    if (typeof e.data.attempt === "number") byAttempt.set(e.data.attempt, origin);
    if (commit) bySubject.set(commit, origin);
    if (!(daemonKilled && e.data.dirtyWorktree === true)
        && e.data.pass === false && e.data.replayMeasurement !== true && typeof e.data.details === "string"
        && normalizeGateFailure(e.data.details) === normalized) counted.add(origin);
  });
  return counted.size;
}

// OBS-1072 add.2: the controls a terminal would consume — OSC strings (ESC ] … BEL/ST), CSI sequences
// (SGR included), other ESC sequences and stray C0 bytes but tab and newline. Applied only to the
// human-facing excerpts a worker brief or a scope hint reads; the journal row, the receipt bytes and
// the failure fingerprint keep the raw text.
const TERMINAL_CONTROL_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]?|[\x00-\x08\x0b-\x1f\x7f]/g;
export const readableExcerpt = (text: string): string => text.replace(TERMINAL_CONTROL_RE, "");

/**
 * One-line display text for a recorded crash: every C0 control but tab and newline, DEL and every C1
 * control prints as its visible escape (`\x1b`, `\u009b`), so no 7-bit or 8-bit OSC/CSI/ST sequence
 * reaches a terminal and the reader still sees the text carried one; tabs and line breaks collapse to
 * one space. The journal row keeps the raw bytes.
 */
export const visibleControls = (text: string): string =>
  text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, (c) => {
    const code = c.charCodeAt(0).toString(16);
    return c < "\x80" ? `\\x${code.padStart(2, "0")}` : `\\u${code.padStart(4, "0")}`;
  }).replace(/\s+/gu, " ").trim();

/** What each funded repair's next battery actually reached. A repair spends its budget only
 * when that battery reaches one of the gates it was funded to fix; an earlier red is evidence that
 * this repair never got its funded turn, not a charge against the repair ladder. */
export interface RepairReach {
  repair: number;
  funded: string[];
  reached: string[];
  diedAt?: string;
  charged: boolean;
}

export function repairReachSinceApproval(events: JournalEvent[], taskId: string): RepairReach[] {
  const repairs: Array<RepairReach & { launched: boolean; closed: boolean }> = [];
  for (const e of workerRoutingEvents(effectiveEvents(events), taskId)) {
    if (e.event === "task-approved") {
      repairs.length = 0;
    } else if (e.event === "repair-attempt") {
      const funded = Array.isArray(e.data.gates)
        ? e.data.gates.filter((gate): gate is string => typeof gate === "string")
        : [];
      repairs.push({
        repair: typeof e.data.repair === "number" ? e.data.repair : repairs.length + 1,
        funded,
        reached: [],
        charged: false,
        launched: false,
        closed: false,
      });
    } else {
      const repair = repairs.at(-1);
      if (!repair || repair.closed) continue;
      if (e.event === "worker-launch") {
        if (repair.launched) repair.closed = true;
        else repair.launched = true;
      } else if (repair.launched && e.event === "gate-result" && typeof e.data.gate === "string") {
        if (!repair.reached.includes(e.data.gate)) repair.reached.push(e.data.gate);
        if (e.data.pass === false && repair.diedAt === undefined) repair.diedAt = e.data.gate;
        if (repair.funded.includes(e.data.gate)) repair.charged = true;
      }
    }
  }
  return repairs.map(({ launched: _launched, closed: _closed, ...repair }) => repair);
}

/** Repair slots actually spent this engagement — journal-derived, so a resume inherits it. */
export function repairsSinceApproval(events: JournalEvent[], taskId: string): number {
  return repairReachSinceApproval(events, taskId).filter((repair) => repair.charged).length;
}

/** Recheck releases not yet enacted by a battery (or by a legacy worker launch). */
export function pendingRechecks(events: JournalEvent[]): Set<string> {
  return new Set([...foldDecisions(events).pending]
    .filter(([, decision]) => decision.action.authority === "battery").map(([id]) => id));
}

/**
 * OBS-1075: what an accepted approval still authorises, typed by its release. `worker` funds one
 * dispatch (plain, attempt-cap, review-upheld, scope-request); `battery` funds the recheck battery
 * and no worker; `waiver` satisfies exactly its named gate; `inert` authorises nothing.
 */
export type PendingApprovalAction =
  | { taskId: string; ts: string; authority: "worker"; release: "plain" | typeof ATTEMPT_CAP_RELEASE | typeof REVIEW_UPHELD_RELEASE | "scope-request" }
  | { taskId: string; ts: string; authority: "battery"; release: typeof RECHECK_RELEASE }
  | { taskId: string; ts: string; authority: "waiver"; release: typeof GATE_SATISFIED_RELEASE; gate: GateName }
  | { taskId: string; ts: string; authority: "inert"; release: unknown };

/** The typed authority still owed to each task. */
export function pendingApprovalActions(events: JournalEvent[]): Map<string, PendingApprovalAction> {
  return new Map([...foldDecisions(events).pending].map(([id, decision]) => [id, decision.action]));
}

export function approvalAction(taskId: string, e: JournalEvent): PendingApprovalAction {
  const { release, gate } = e.data;
  const base = { taskId, ts: e.ts };
  if (release === undefined) return { ...base, authority: "worker", release: "plain" };
  if (release === ATTEMPT_CAP_RELEASE || release === REVIEW_UPHELD_RELEASE || release === "scope-request") {
    return { ...base, authority: "worker", release };
  }
  if (release === RECHECK_RELEASE) return { ...base, authority: "battery", release };
  if (release === GATE_SATISFIED_RELEASE && typeof gate === "string" && (GATE_NAMES as readonly string[]).includes(gate)) {
    return { ...base, authority: "waiver", release, gate: gate as GateName };
  }
  return { ...base, authority: "inert", release };
}

const BOOTSTRAP_DEATH = new Set(["bootstrap-retry", "bootstrap-failover"]);
const SAME_SEAT_REQUEUE = new Set(["capacity-requeue", "provider-death-requeue"]);

function retriesWorkerLaunch(row: JournalEvent): boolean {
  return BOOTSTRAP_DEATH.has(row.event) || SAME_SEAT_REQUEUE.has(row.event)
    || (row.event === "channel-exclusion" && row.data.uncharged === true)
    || ((row.event === "channel-exclusion" || row.event === "capacity-failover") && row.data.repairContinues === true);
}

function workerLaunchRefunds(events: readonly JournalEvent[], taskId?: string) {
  const dispositions = new Set<JournalEvent>();
  const ignored = new Set<JournalEvent>();
  const scopeRewinds = new Set<JournalEvent>();
  const suspects = new Set<JournalEvent>();
  // A refund requires both an empty commit range and no snapshot of this launch's edits.
  // Older journals have only the harvest (including the incoming cherry-picks).
  type Turn = { dispatch?: JournalEvent; launch?: JournalEvent; carried?: Set<unknown>; ahead?: unknown; preserved?: boolean; closed?: boolean };
  const turns = new Map<string, Turn>();
  const measuresRange = (launch?: JournalEvent) => launch?.data.measuresCommitsAhead === true || launch?.data.launchHead !== undefined;
  const spent = (turn?: Turn) => !!turn?.launch && (turn.preserved === true
    || (turn.ahead !== 0 && (turn.ahead !== undefined || measuresRange(turn.launch))));
  for (const row of events) {
    const id = row.taskId;
    if (!id || (taskId !== undefined && id !== taskId)) continue;
    if (row.event === "task-dispatch") {
      turns.set(id, { dispatch: row });
      continue;
    }
    const latest = turns.get(id);
    const turn = latest?.closed ? undefined : latest;
    const dispatch = turn?.dispatch;
    const launch = turn?.launch;
    const matches = (key: string, target?: JournalEvent) => row.data[key] === undefined || row.data[key] === target?.data[key];
    if (row.event === "worker-launch") {
      if (!dispatch || (dispatch.data.attempt === undefined || matches("attempt", dispatch))
        && (dispatch.data.workerDispatchOrdinal === undefined || matches("workerDispatchOrdinal", dispatch))) {
        turns.set(id, { dispatch, launch: row, carried: turn?.carried });
      }
      continue;
    }
    if (!turn) continue;
    if (row.event === "worktree-recreation" && !launch && Array.isArray(row.data.carried)) turn.carried = new Set(row.data.carried);
    const scope = row.event === "scope-authoring" || row.event === "scope-request";
    if (scope) {
      // OBS-547 / ES-2 use a one-based ordinal and close the latest dispatch. Rewind only
      // its accounting. Routing, authorship and approvals still see the launch. Rows
      // without a classification flag retain the legacy empty-turn fallback.
      if (dispatch && (row.data.chargeable === false || (row.data.chargeable === undefined && !spent(turn)))) {
        scopeRewinds.add(dispatch);
      }
      turn.closed = true;
      continue;
    }
    if (!matches("attempt", dispatch ?? launch) || !matches("workerDispatchOrdinal", dispatch ?? launch)
      || !matches("nonce", launch)) continue;
    if (row.event === "worktree-preserved" && launch) {
      // Before the reap recorded its nonce, only the launch window and producer
      // identified the writer. A ref pinning HEAD or an incoming patch adds no work.
      const { ref, producer, producerAttempt } = row.data;
      const prefix = "refs/tickmarkr/preserved/";
      if (typeof ref !== "string" || !ref.startsWith(prefix)) continue;
      const hash = ref.slice(prefix.length);
      if (!hash || hash === (launch.data.launchHead ?? row.data.launchHead) || turn.carried?.has(ref) || turn.carried?.has(hash)) continue;
      if (producerAttempt !== undefined && producerAttempt !== (dispatch ?? launch).data.attempt) continue;
      const seat = DispatchAssignmentSchema.safeParse(dispatch?.data.assignment);
      if (seat.success && producer !== undefined && producer !== "unknown" && producer !== channelKey(seat.data)) continue;
      turn.preserved = true;
      continue;
    }
    const suspect = row.event === "channel-suspect";
    if (suspect) {
      const seat = DispatchAssignmentSchema.safeParse(dispatch?.data.assignment);
      if (!dispatch || !seat.success || !suspectClosesDispatch(row, dispatch, channelKey(seat.data), launch)) continue;
      suspects.add(row);
    }
    if ((row.event === "worker-result" || suspect) && "commitsAhead" in row.data) turn.ahead ??= row.data.commitsAhead;
    if (isHarvested(row) && !measuresRange(launch) && Array.isArray(row.data.commits)) {
      turn.ahead ??= row.data.commits.filter((hash) => !turn.carried?.has(hash)).length;
    }
    if (!suspect && !retriesWorkerLaunch(row)) continue;
    turn.closed = true;
    if (spent(turn)) continue;
    dispositions.add(row);
    if (dispatch) ignored.add(dispatch);
    if (launch) ignored.add(launch);
  }
  return { dispositions, ignored, scopeRewinds, suspects, spent: taskId !== undefined && spent(turns.get(taskId)) };
}

/** Live routing reads the same launch evidence as replay, including a pre-result suspect. */
export function workerLaunchSpent(events: readonly JournalEvent[], taskId: string): boolean {
  return workerLaunchRefunds(events, taskId).spent;
}

/** Dispositions that keep the worker's decision, brief and repair turn owed. */
export function workerRetryDispositions(events: readonly JournalEvent[], taskId: string): Set<JournalEvent> {
  return workerLaunchRefunds(events, taskId).dispositions;
}

/** R-REFUND: a refunded launch and its dispatch do not spend routing decisions. */
export function workerRoutingEvents(events: readonly JournalEvent[], taskId?: string): JournalEvent[] {
  const { ignored } = workerLaunchRefunds(events, taskId);
  return events.filter((row) => (taskId === undefined || row.taskId === taskId) && !ignored.has(row));
}

export function lastRoutedDispatch(events: readonly JournalEvent[], taskId: string): JournalEvent | undefined {
  return workerRoutingEvents(events, taskId).reverse().find((row) => row.event === "task-dispatch");
}

export function routedAssignment(events: readonly JournalEvent[], taskId: string): Assignment | undefined {
  return DispatchAssignmentSchema.safeParse(lastRoutedDispatch(events, taskId)?.data.assignment).data;
}

/** The effective approval still owed a worker turn, including after a refunded launch. */
export function pendingReviewUphold(events: JournalEvent[], taskId: string): JournalEvent | undefined {
  const decision = foldDecisions(events).pending.get(taskId);
  return decision?.action.release === REVIEW_UPHELD_RELEASE ? decision.row : undefined;
}

// Only effective releases reach this predicate. Plain and scope approvals keep the
// attempt's failure context. An uphold selects its own verdict and a recheck remeasures.
const resetsRepair = (e: JournalEvent) => e.event === "task-approved"
  && (e.data.release === GATE_SATISFIED_RELEASE || e.data.release === REVIEW_UPHELD_RELEASE || e.data.release === RECHECK_RELEASE);

/**
 * Why the last attempt failed, one row per journaled cause, in the daemon's own `source: details`
 * shape. The daemon builds that brief in a loop-local variable, which dies with the process: a resumed
 * or `--retry-failed` run rebuilt the prompt from nothing and dispatched a retry that had lost the
 * reason it was retrying — OBS-254's class, one layer below the upheld brief. Re-derived here so the
 * bytes the journal already holds cannot be taken away by any reset of attempt or channel state.
 *
 * A dispatch reservation retains the prior brief across worktree recreation, setup, prompt write
 * and slot allocation. A surviving worker launch retires it. A dead dispatch can record its own
 * error for the next retry. A release that changes the repair starts a new brief.
 * The operator's stated reasons ride after those rows
 * as `standingRulings` (OBS-1150): no launch and no waive resets them.
 */
export function journaledFailureBrief(events: JournalEvent[], taskId: string,
  shorten?: (gate: string, details: string, evidence: unknown, oracles: unknown) => string | undefined, task?: Task): string[] {
  // Only the rows that survive the loop are written out: an earlier attempt's output is not worth shortening.
  let rows: (() => string)[] = [];
  let funded = false;
  let diagnostic: (() => string)[] = [];
  // Row 620: what an interrupted test run said counts only until the tests have run again.
  let interrupted: (() => string) | undefined;
  for (const e of workerRoutingEvents(effectiveEvents(events), taskId)) {
    if (e.event === "worker-launch" || resetsRepair(e)) {
      // OBS-1074: an unmeasured legacy recheck can still explain an ordinary
      // park. Never include an old repair or send that diagnostic to a worker.
      diagnostic = !funded && e.event === "task-approved" && e.data.release === RECHECK_RELEASE
        && e.data.onRed === undefined ? rows : [];
      rows = [];
      funded = false;
    } else if (e.event === "repair-attempt") funded = true;
    if (funded || e.event === "gate-result" || e.event === "recheck-battery" || e.event === "task-dispatch") diagnostic = [];
    const again = e.event === "gate-result" && e.data.gate === "test" && e.data.skipped !== true && e.data.testExecution !== "unexecuted"
      && (e.data.pass === true || e.data.testExecution !== "reused");
    if (again && (e.data.infra !== true || e.data.disposition === "interrupted")) {
      rows = rows.filter((row) => row !== interrupted);
      interrupted = undefined;
    }
    if (e.event === "gate-result" && e.data.pass === false && e.data.skipped !== true
             && typeof e.data.details === "string") {
      const { gate, details, failureEvidence, oracles } = e.data;
      const say = () => {
        const excerpt = readableExcerpt(details);
        return `${gate}: ${shorten?.(String(gate), excerpt, failureEvidence, oracles) ?? excerpt}`;
      };
      rows.push(say);
      if (gate === "test" && e.data.disposition === "interrupted") interrupted = say;
    }
    else if (e.event === "delivery-readiness-failed" && typeof e.data.transcript === "string") {
      const row = `dispatch: delivery readiness failed after ${e.data.waitedMs}ms; pane transcript:\n${e.data.transcript}`;
      rows.push(() => row);
    } else if (e.event === "task-failed" && e.data.kind === "dispatch" && typeof e.data.error === "string"
        && !stoppedBeforeDispatch(events, e, events.indexOf(e))) {
      const row = `dispatch: ${e.data.error}`;
      rows.push(() => row);
    }
  }
  return [...[...diagnostic, ...rows].map((row) => row()), ...standingRulings(events, taskId, task).map((ruling) => `approval: ${ruling}`)];
}

/**
 * OBS-1150: an operator's approval reason is a ruling on the TASK, not on the attempt it released.
 * The failure rows above are spent at the next worker-launch and the review context once bound only
 * the newest reason, so ruling A vanished at the first launch after it and a later ruling B replaced
 * it. Every effective reason therefore stands, oldest first, for the whole run; a repeat is carried
 * once. A gate-satisfied release accepts a gate's verdict rather than ruling on the work, so its
 * reason adds no standing ruling — and, being no ruling, it retires none either.
 * With `task`, a reason given for the task that was there before a recompile rules nothing on this one (`decidedOn`).
 */
export function standingRulings(events: JournalEvent[], taskId: string, task?: Task): string[] {
  const rulings: string[] = [];
  for (const e of effectiveEvents(events)) { // OBS-1178: a refused or unsound approval rules nothing
    if (e.taskId !== taskId || e.event !== "task-approved" || e.data.release === GATE_SATISFIED_RELEASE || !decidedOn(e, task, events)) continue;
    const reason = typeof e.data.reason === "string" ? e.data.reason.trim() : "";
    if (reason && !rulings.includes(reason)) rulings.push(reason);
  }
  return rulings;
}

/** Never infer a cross-path alias from a symbol, sentence, or hash. */
export function reviewFingerprintMatches(candidate: unknown, fingerprint: string): boolean {
  return typeof candidate === "string"
    && candidate.replace(/^\s*fingerprint\s*:\s*/i, "").replace(/\s+/g, "") === fingerprint.replace(/\s+/g, "");
}

export function observedReviewFingerprints(finding: StructuredFinding): string[] {
  const observed = Array.isArray(finding.observedFingerprints)
    ? finding.observedFingerprints.filter((id) => typeof id === "string") : [];
  return [...new Set([finding.fingerprint, ...observed])];
}

const reviewNoteIdentity = (note: string): string => note.replace(LINE_REF_RE, "").replace(/\s+/g, " ").trim();

/** OBS-1195: the anchor row a verdict's recorded settled comment spells, or undefined if malformed. */
function settledAnchorRow(anchor: unknown): StructuredFinding | undefined {
  if (!anchor || typeof anchor !== "object") return undefined;
  const { path, line, body, disposition } = anchor as Record<string, unknown>;
  if (typeof path !== "string" || !Number.isInteger(line) || typeof body !== "string") return undefined;
  if (disposition !== "deferred" && disposition !== "resolved") return undefined;
  return structuredFindings("review", `- ${path}:${line} — ${body}`).find((finding) => finding.class === "review:anchored");
}

function distinctReviewFinding(row: StructuredFinding): StructuredFinding {
  const identity = JSON.stringify([reviewNoteIdentity(row.note), row.codeIdentity ?? null]);
  const symbol = `${row.symbol}#${createHash("sha256").update(identity).digest("hex").slice(0, 12)}`;
  return { ...row, symbol, fingerprint: `${row.class}|${row.path}|${symbol}` };
}

/** Re-seat only an unambiguous, positively linked chain; retain the newest evidence path. */
export function carryReviewFindings(
  priors: readonly StructuredFinding[], rows: readonly StructuredFinding[], resolvedFingerprints: ReadonlySet<string> = new Set(),
): StructuredFinding[] {
  const open = [...priors];
  const currentAnchors = new Set<StructuredFinding>();
  const parentSpellings = new Map<string, string | undefined>();
  const carry = (row: StructuredFinding, newest: StructuredFinding, prior?: StructuredFinding): StructuredFinding => {
    // Gate-side carries lack the task's resolved set. On every fold branch, discard retired
    // aliases they imported unless this chain already owned them.
    if (Array.isArray(newest.observedFingerprints)) {
      const priorObserved = prior ? observedReviewFingerprints(prior) : [];
      newest = { ...newest, observedFingerprints: newest.observedFingerprints
        .filter((id) => !resolvedFingerprints.has(id) || priorObserved.includes(id)) };
    }
    if (row.class === "review:anchored") currentAnchors.add(newest);
    else {
      // Ambiguous current entries cannot supply an anchor's parent.
      const from = row.fingerprint;
      parentSpellings.set(from, parentSpellings.has(from) && parentSpellings.get(from) !== newest.fingerprint
        ? undefined : newest.fingerprint);
    }
    return newest;
  };
  for (const row of rows) {
    const identity = row.codeIdentity;
    const matches = open.filter((prior) => {
      if (prior.class !== row.class) return false;
      if (row.reraisedFrom) return rows.filter((other) => other.reraisedFrom === row.reraisedFrom).length === 1
        && observedReviewFingerprints(prior).includes(row.reraisedFrom);
      if (identity?.definition && identity.defect && prior.codeIdentity) {
        return prior.codeIdentity.definition === identity.definition && prior.codeIdentity.defect === identity.defect;
      }
      return prior.fingerprint === row.fingerprint && reviewNoteIdentity(prior.note) === reviewNoteIdentity(row.note);
    });
    if (matches.length === 1) {
      const prior = matches[0]!;
      // Positive lineage grants neither a resolved chain's nor another open defect's spelling.
      let newest = row;
      while (resolvedFingerprints.has(newest.fingerprint)
        || open.some((other) => other !== prior && observedReviewFingerprints(other).includes(newest.fingerprint))) {
        newest = distinctReviewFinding(newest);
      }
      const priorObserved = observedReviewFingerprints(prior);
      const observed = [...new Set([...priorObserved, ...observedReviewFingerprints(newest)])];
      open[open.indexOf(prior)] = carry(row, {
        ...newest,
        ...(prior.codeIdentity && !newest.codeIdentity ? { codeIdentity: prior.codeIdentity } : {}),
        ...(observed.length > 1 || newest.observedFingerprints ? { observedFingerprints: observed } : {}),
      }, prior);
    } else {
      // Two defects may name the same definition. Preserve both, with a copyable full triple.
      // Deferrals intentionally replace their rationale without changing their note.
      const collision = resolvedFingerprints.has(row.fingerprint)
        || open.some((prior) => observedReviewFingerprints(prior).includes(row.fingerprint));
      if (collision) {
        let distinct = distinctReviewFinding(row);
        // A generated spelling may itself belong to a resolved chain or one that has moved away.
        // Reuse only a matching row; otherwise keep minting until the spelling is unowned.
        while (true) {
          if (resolvedFingerprints.has(distinct.fingerprint)) {
            distinct = distinctReviewFinding(distinct);
            continue;
          }
          const owners = open.filter((prior) => observedReviewFingerprints(prior).includes(distinct.fingerprint));
          if (owners.length === 0) {
            open.push(carry(row, distinct));
            break;
          }
          if (owners.length === 1 && reviewNoteIdentity(owners[0]!.note) === reviewNoteIdentity(row.note)) {
            const prior = owners[0]!;
            open[open.indexOf(prior)] = carry(row, {
              ...prior, ...distinct,
              observedFingerprints: [...new Set([...observedReviewFingerprints(prior), ...observedReviewFingerprints(distinct)])],
            }, prior);
            break;
          }
          distinct = distinctReviewFinding(distinct);
        }
      } else open.push(carry(row, row));
    }
  }
  // A gate binds a current comment before the fold knows which spellings are retired. Re-point
  // only this verdict's anchors, after every parent has its final id and before retirement filtering.
  return open.map((finding) => {
    const parent = currentAnchors.has(finding) && finding.boundTo ? parentSpellings.get(finding.boundTo) : undefined;
    return parent && parent !== finding.boundTo ? { ...finding, boundTo: parent } : finding;
  });
}

/**
 * T6: the review findings still OUTSTANDING on a task. A review finding is a property of the TASK,
 * not of the attempt that drew it: it stays outstanding until a later review PASSES on the task (or
 * an operator approval settles it), and it therefore travels on EVERY dispatch until then.
 *
 * The two carries beside this one are attempt-scoped by construction and both lose it. The funded
 * repair (`pendingRepairFindings`) is spent at the next `worker-launch` and is budgeted at two per
 * engagement; `journaledFailureBrief` is reset at that same launch, so it hands the next brief only
 * the LAST attempt's bytes. The moment one attempt fails for an unrelated reason — a red build, a
 * refused tree, or a death that produces no verdict at all and journals no gate row whatsoever — the
 * outstanding finding is in neither carry, and the run re-derives the task from the spec and lands on
 * the same gap the reviewer already anchored.
 *
 * Retirement is closed and narrow: a review that PASSED, or the one approval that accepts the review
 * gate itself (`GATE_SATISFIED_RELEASE` stamped `gate: "review"` — the operator taking the diff the
 * reviewer rejected). Every other approval RETAINS. `--uphold` funds an attempt to FIX the findings;
 * `--recheck` and an attempt-cap release fund another dispatch and say nothing about the reviewer's
 * objection; a plain human-gate approval predates any review; a gate-satisfied release naming some
 * other gate settled that gate, not this one. Reading "approved" as "settled" is how a still-open
 * finding was dropped at the exact moment the operator paid for another attempt to fix it. A review
 * that DECLINED (`skipped`) is not a verdict and neither adds nor retires — fail closed. Findings are
 * linked by validated lineage across paths; observed spellings remain a closed list. Repeating the
 * same row carries it once, while distinct defects sharing a symbol retain separate fingerprints.
 *
 * v2.1.5 T2: a passing review settles the findings it BLOCKED on. It does not settle the ones it
 * DEFERRED — those it saw, declined to block on, and recorded a rationale for, and nothing has fixed
 * them. So a pass retires the blocking set and re-seats its own deferrals, and the two retirements
 * stay distinguishable: the blocking finding is gone, the deferral travels on as accepted work.
 *
 * A deferral's bound is the SAME single release as a blocking finding's — the operator accepting the
 * review gate itself (`GATE_SATISFIED_RELEASE` stamped `gate: "review"`), the one approval in which a
 * human actually looked at what the reviewer waved through. It is deliberately NOT bounded by a round
 * count or by a time window: both retire a finding by arithmetic nobody read, which is the silent drop
 * this fold exists to refuse. Nor can it accumulate — a reviewer restating the same path/note round
 * after round re-seats ONE fingerprint, and a revised rationale replaces the prior rationale on that
 * row. N rounds of the same concern therefore carry the newest accepted explanation once, not N rows.
 */
type JudgmentCriterion = { id: string; key: string; met: boolean; paths: string[] };
type JournalJudgment = { commit: string; judge?: string; criteria: JudgmentCriterion[] };

/** Queue row 626, shared by the writer and reader. */
function durableJudgment(data: Record<string, unknown>): JournalJudgment | undefined {
  const { judgment, judgeIndependent: independence, adjudication } = data;
  if (!judgment || typeof judgment !== "object") return undefined; // R1: require a well-formed judgment.
  const { commit, judge, criteria } = judgment as Record<string, unknown>;
  if (typeof commit !== "string" || !commit || !Array.isArray(criteria)) return undefined;
  const rows = criteria.filter((c): c is JudgmentCriterion =>
    !!c && typeof c.id === "string" && typeof c.key === "string" && typeof c.met === "boolean"
    && Array.isArray(c.paths) && c.paths.every((p: unknown) => typeof p === "string"));
  if (rows.length !== criteria.length) return undefined;
  const record = { commit, ...(typeof judge === "string" ? { judge } : {}), criteria: rows };
  if (independence === undefined || independence === true) return record; // R2: ordinary judgment.
  if (independence === false && adjudication && typeof adjudication === "object") {
    const { adjudicatorIndependent, agreed, criteria: ids } = adjudication as Record<string, unknown>;
    if (adjudicatorIndependent === true && agreed === true && Array.isArray(ids)
        && ids.every((id) => typeof id === "string")) {
      const confirmed = rows.filter((c) => ids.includes(c.id));
      if (confirmed.length) return { ...record, criteria: confirmed }; // R3: only the confirmed criterion records.
    }
  }
  return undefined; // R4: no durable vote from the remaining rows.
}

/** OBS-1151: this task's journaled judgments, newest first — subjects to compare a fresh ruling against,
 * never verdicts to reuse. A row without a well-formed judgment (legacy, park, unparseable) is skipped. */
export function priorJudgments(events: readonly JournalEvent[], taskId: string): JournalJudgment[] {
  const out: JournalJudgment[] = [];
  for (const e of events) {
    // Queue row 626 R1–R4: validate the record, then apply the same voting table as the writer.
    // Older rows stay in the journal, including stand-in agreements without explicit independence.
    if (e.taskId !== taskId || e.event !== "gate-result" || e.data.gate !== "acceptance") continue;
    const judgment = durableJudgment(e.data);
    if (judgment) out.unshift(judgment);
  }
  return out;
}

export function outstandingReviewFindings(events: JournalEvent[], taskId: string): StructuredFinding[] {
  let open: StructuredFinding[] = [];
  // Resolved chains own every spelling they observed for the rest of this task. A waive
  // accepts the gate without resolving its chains, so it contributes no spellings here.
  const resolvedFingerprints = new Set<string>();
  for (const e of effectiveEvents(events)) { // OBS-1178: only an effective review waive retires findings
    if (e.taskId !== taskId) continue;
    if (e.event === "task-approved") {
      if (e.data.release === GATE_SATISFIED_RELEASE && e.data.gate === "review") open = [];
      continue;
    }
    if (e.event !== "gate-result" || e.data.gate !== "review" || e.data.skipped === true) continue;
    // Rejected or missing verdicts carry diagnostics, not accepted findings or closures.
    if (e.data.unparseable === true || e.data.noVerdict === true || e.data.cause !== undefined) continue;
    // A failed review can resolve one chain while re-raising another. Only observed, uniquely
    // matched spellings retire a chain; skipped/no-verdict rows were excluded above.
    // OBS-1195: every parent chain this verdict resolved or explicitly deferred; an anchor bound to one
    // retires whether it was carried in or restated by this same verdict.
    const retiredParents = new Set<string>();
    if (Array.isArray(e.data.resolved)) {
      const resolved = e.data.resolved;
      const settled = new Set(resolved.flatMap((id) => {
        const matches = open.filter((finding) => finding.class === "review:material"
          && observedReviewFingerprints(finding).some((fp) => reviewFingerprintMatches(id, fp)));
        return matches.length === 1 ? matches : [];
      }));
      // OBS-1195: an anchor explicitly bound to a settled chain retires with it; unbound ones stay.
      for (const id of [...settled].flatMap(observedReviewFingerprints)) {
        retiredParents.add(id);
        resolvedFingerprints.add(id);
      }
      open = open.filter((finding) => !settled.has(finding));
    }
    // OBS-1195: a failed verdict that restates a bound anchor's parent ONLY as a deferral (its deferred
    // entry echoes the prior's id and no material entry claims it) has explicitly deferred that parent,
    // so the anchor retires. The parent chain itself keeps whatever the closure lists said of it.
    // A material row's `reraisedFrom` is this verdict's claim only when its own reraised list names that
    // id; a link an earlier verdict drew (carried metadata) is lineage and claims nothing here. Without a
    // reraised list to check against, every link counts as a claim — fail closed.
    const rows = findingRows(e, "review");
    const reraisedHere = Array.isArray(e.data.reraised) ? e.data.reraised.filter((id): id is string => typeof id === "string") : undefined;
    const claimedByMaterial = new Set(rows.filter((row) => !isDeferredFinding(row) && row.reraisedFrom
      && (reraisedHere === undefined || reraisedHere.some((id) => reviewFingerprintMatches(id, row.reraisedFrom!)))).map((row) => row.reraisedFrom));
    const deferredParents = rows.filter((row) => isDeferredFinding(row) && row.reraisedFrom && !claimedByMaterial.has(row.reraisedFrom))
      .map((row) => row.reraisedFrom!);
    for (const finding of open) {
      if (finding.class !== "review:material" || !observedReviewFingerprints(finding).some((fp) => deferredParents.includes(fp))) continue;
      for (const id of observedReviewFingerprints(finding)) retiredParents.add(id);
    }
    const boundToRetired = (finding: StructuredFinding) => finding.boundTo !== undefined && retiredParents.has(finding.boundTo);
    open = open.filter((finding) => !boundToRetired(finding));
    // OBS-1195: a later verdict that re-anchors a carried anchor to a deferred entry or a resolved prior
    // settles that anchor explicitly. Only its own identity (path, symbol and note), uniquely matched,
    // retires it; a bare path coincidence binds nothing.
    if (Array.isArray(e.data.settledAnchors)) {
      const retired = new Set(e.data.settledAnchors.flatMap((anchor) => {
        const row = settledAnchorRow(anchor);
        // Identity, not fingerprint: a collision-disambiguated anchor carries a `symbol#hash` spelling.
        const matches = row ? open.filter((finding) => finding.class === "review:anchored" && finding.path === row.path
          && (finding.symbol === row.symbol || finding.symbol.startsWith(`${row.symbol}#`))
          && reviewNoteIdentity(finding.note) === reviewNoteIdentity(row.note)) : [];
        return matches.length === 1 ? matches : [];
      }));
      open = open.filter((finding) => !retired.has(finding));
    }
    if (e.data.pass !== false) {
      // a later review PASSED on this task: every finding it BLOCKED on is settled …
      for (const id of open.filter((finding) => !isDeferredFinding(finding)).flatMap(observedReviewFingerprints)) {
        resolvedFingerprints.add(id);
      }
      open = open.filter(isDeferredFinding);
      // … and no deferral is, whether or not this pass restated it. A pass is silent about a
      // deferral it does not mention: the concern is unfixed either way, and the reviewer that
      // waved it through is not the release that accepts it. Retiring on omission would drop it on
      // the very next round — the same silent drop by a different door.
      open = carryReviewFindings(open, findingRows(e, "review").filter(isDeferredFinding), resolvedFingerprints);
    } else {
      // OBS-1195: a repeated comment bound to a parent this verdict resolved or deferred is not re-seated.
      open = carryReviewFindings(open, rows, resolvedFingerprints).filter((finding) => !boundToRetired(finding));
    }
  }
  return open;
}

/**
 * OBS-1019 add.2: each outstanding material chain with the number of valid review verdicts that
 * re-raised it since the last review pass or review-gate waive. Only a chain's own observed spellings
 * count, so an unrelated finding sharing a path never lengthens it.
 */
export function reraisedReviewChains(events: JournalEvent[], taskId: string): Array<{ finding: StructuredFinding; reraises: number }> {
  let verdicts: JournalEvent[] = [];
  for (const e of effectiveEvents(events)) {
    if (e.taskId !== taskId) continue;
    if (e.event === "task-approved" && e.data.release === GATE_SATISFIED_RELEASE && e.data.gate === "review") verdicts = [];
    if (e.event !== "gate-result" || e.data.gate !== "review" || e.data.skipped === true) continue;
    if (e.data.unparseable === true || e.data.noVerdict === true || e.data.cause !== undefined) continue;
    verdicts = e.data.pass === false ? [...verdicts, e] : [];
  }
  return outstandingReviewFindings(events, taskId)
    .filter((finding) => finding.class === "review:material")
    .map((finding) => ({
      finding,
      reraises: verdicts.filter((e) => Array.isArray(e.data.reraised) && e.data.reraised
        .some((id) => observedReviewFingerprints(finding).some((fp) => reviewFingerprintMatches(id, fp)))).length,
    }));
}

/**
 * Project the repair ledger after binding/refusal adjudication. A refused
 * release and the repair row it funded are withdrawn together, so an independent
 * repair that preceded them retains its own history. Refunds remove spending
 * rows from this replay; cancellation and completion still apply.
 */
function replayRepairFunding(
  events: readonly JournalEvent[],
  effective: ReadonlySet<number>,
  refused: ReadonlySet<number>,
  refusalTasks: ReadonlySet<string>,
  pending: ReadonlyMap<string, DecisionLine>,
  refunded: ReadonlySet<JournalEvent>,
) {
  const repairs = new Map<string, RepairFunding>();
  const repairOwners = new Map<string, number>();
  const capLaunches = new Map<string, JournalEvent>();
  const upholdBriefs = new Map<string, { row: JournalEvent; line: number; details: string }>();
  const cancelledUpholds = new Set<string>();
  const lastApproval = new Map<string, number>();
  const lastEffectiveUphold = new Set<string>();
  const lastReviewFail = new Map<string, string>();
  const removed = new Set<string>();
  const clearRepair = (taskId: string) => {
    repairs.delete(taskId);
    repairOwners.delete(taskId);
    capLaunches.delete(taskId);
    upholdBriefs.delete(taskId);
  };

  for (const [index, row] of events.entries()) {
    const taskId = row.taskId;
    if (!taskId || removed.has(taskId)) continue;
    const event = row.event;
    if (event === TASK_REMOVED_EVENT || event === "task-done" || event === "repair-cancelled") {
      clearRepair(taskId);
      if (event === TASK_REMOVED_EVENT) removed.add(taskId);
      if (event === "repair-cancelled" && lastEffectiveUphold.has(taskId)) cancelledUpholds.add(taskId);
    } else if (event === APPROVAL_REFUSED) {
      const owner = repairOwners.get(taskId);
      if (owner !== undefined && Array.isArray(row.data.lines) && row.data.lines.includes(owner)) clearRepair(taskId);
    } else if (event === "repair-attempt") {
      const owner = refusalTasks.has(taskId)
        ? repairApprovalLine(events, index) ?? (row.data.uphold === true ? lastApproval.get(taskId) : undefined)
        : undefined;
      if (owner !== undefined && refused.has(owner)) continue;
      clearRepair(taskId);
      if (typeof row.data.findings === "string") {
        repairs.set(taskId, { row, findings: row.data.findings });
        if (owner !== undefined) repairOwners.set(taskId, owner);
      }
    } else if (event === "task-approved") {
      const line = physicalLine(events, index);
      if (effective.has(line) || refused.has(line)) {
        if (row.data.release === REVIEW_UPHELD_RELEASE) lastApproval.set(taskId, line);
        else lastApproval.delete(taskId);
      }
      if (!effective.has(line)) continue;
      const action = approvalAction(taskId, row);
      if (action.authority === "inert") continue;
      if (action.release === REVIEW_UPHELD_RELEASE) lastEffectiveUphold.add(taskId);
      else lastEffectiveUphold.delete(taskId);
      cancelledUpholds.delete(taskId);
      const repair = repairs.get(taskId);
      upholdBriefs.delete(taskId);
      if (resetsRepair(row)) {
        const launched = capLaunches.has(taskId);
        clearRepair(taskId);
        if (action.release !== REVIEW_UPHELD_RELEASE) continue;
        const gates = repair?.row.data.gates;
        const sameGate = !launched && Array.isArray(gates) && gates.length === 1 && gates[0] === "review";
        const stillOwed = pending.get(taskId)?.row === row;
        if (!sameGate && !stillOwed) continue;
        const verdict = upheldVerdictIndex(events, row);
        const boundDetails = verdict === undefined ? undefined : events[verdict]!.data.details;
        if (sameGate && typeof boundDetails === "string" && repair?.findings === `review: ${boundDetails}`) {
          repairs.set(taskId, { row, findings: repair.findings });
          repairOwners.set(taskId, line);
        } else if (stillOwed) {
          const details = verdict === undefined ? lastReviewFail.get(taskId) : boundDetails;
          if (typeof details === "string" && details) upholdBriefs.set(taskId, { row, line, details });
        }
      } else if (repair?.row.data.capRepair) {
        clearRepair(taskId);
      }
    } else if (event === "gate-result" && row.data.gate === "review") {
      if (row.data.pass === false && typeof row.data.details === "string") lastReviewFail.set(taskId, row.data.details);
      else if (row.data.pass === true && row.data.skipped !== true) {
        lastReviewFail.delete(taskId);
        upholdBriefs.delete(taskId);
      }
    } else if (event === "worker-launch" && !refunded.has(row)) {
      if (repairs.get(taskId)?.row.data.capRepair) capLaunches.set(taskId, row);
      else clearRepair(taskId);
    } else if (event === "worker-result") {
      const launch = capLaunches.get(taskId);
      if (launch && ["attempt", "workerDispatchOrdinal", "nonce"].every((key) =>
        row.data[key] === undefined || launch.data[key] === undefined || row.data[key] === launch.data[key])) clearRepair(taskId);
    }
  }
  return { repairs, upholdBriefs, cancelledUpholds };
}

export function pendingRepairFunding(events: JournalEvent[], taskId: string): RepairFunding | undefined {
  return foldDecisions(events).repairs.get(taskId);
}

/** The findings a funded repair must carry into the next dispatch, or undefined if none is pending. */
export function pendingRepairFindings(events: JournalEvent[], taskId: string): string | undefined {
  return pendingRepairFunding(events, taskId)?.findings;
}

const RetryDefinitionSchema = z.object({ fingerprint: z.string().regex(/^[a-f0-9]{16}$/), files: z.array(z.string()) });
const sameDefinition = (a: z.infer<typeof RetryDefinitionSchema>, b: z.infer<typeof RetryDefinitionSchema>) =>
  a.fingerprint === b.fingerprint && JSON.stringify(a.files) === JSON.stringify(b.files);

function graphSplitApproval(row: JournalEvent): boolean {
  return row.event === "task-approved" && row.data.via === "resume"
    && (row.data.engagement as { cause?: unknown } | undefined)?.cause === "graph-changed";
}

/** The split approval is effective only after a published graph and an observed task-work read. */
function resetsRetryBan(events: JournalEvent[], approval: JournalEvent, ban: JournalEvent): boolean {
  if (!graphSplitApproval(approval)) return false;
  const split = approval.data.engagement as { from?: unknown; to?: unknown; rehash?: unknown };
  const proof = RetryDefinitionSchema.safeParse(ban.data.definition);
  const from = RetryDefinitionSchema.safeParse(split.from);
  const to = RetryDefinitionSchema.safeParse(split.to);
  if (!proof.success || !from.success || !to.success
    || !sameDefinition(proof.data, from.data) || sameDefinition(from.data, to.data)) return false;
  const binding = recordedBinding(approval.data.park);
  const rehash = events.findIndex((_, index) => physicalLine(events, index) === approval.data.rehashLine);
  const parkIndex = events.findIndex((_, index) => physicalLine(events, index) === binding?.line);
  const park = events[parkIndex];
  const parked = RetryDefinitionSchema.safeParse(park?.data.definition);
  const audit = events[rehash];
  const claimed = split.rehash as { from?: unknown; to?: unknown } | undefined;
  return park?.event === "task-human" && park.taskId === ban.taskId && park.ts === binding?.ts
    && parked.success && sameDefinition(parked.data, from.data)
    && events.indexOf(ban) < parkIndex && parkIndex < rehash
    && rehash < events.indexOf(approval) && removalTransitions(events).published.has(rehash)
    && audit?.data.releaseKey === approval.data.releaseKey
    && claimed?.from === (audit?.data.from ?? null) && claimed?.to === audit?.data.to;
}

/**
 * The gate whose identical failure banned an identical retry of the NEXT dispatch — bound to the
 * channel that produced it, so a verdict that has already moved the work elsewhere is not refused for
 * a channel it is no longer using, and a later unrelated failure is not parked under a stale reason.
 */
export function activeRetryBan(events: JournalEvent[], taskId: string, channel: string): string | undefined {
  let pending: JournalEvent | undefined;
  for (const e of workerRoutingEvents(effectiveEvents(events), taskId)) { // OBS-1178: a refused or unsound recheck lifts no ban
    if (e.event === "gate-fingerprint-cap") pending = e;
    else if (e.event === "worker-launch"
      || (pending && resetsRetryBan(events, e, pending))
      || (e.event === "task-approved" && e.data.release === RECHECK_RELEASE && !graphSplitApproval(e))) pending = undefined;
  }
  return pending && typeof pending.data.channel === "string"
    && channelRouteIdentity(pending.data.channel) === channelRouteIdentity(channel)
    && typeof pending.data.gate === "string"
    ? pending.data.gate
    : undefined;
}

function pendingConsultReroutes(history: JournalEvent[], effective: JournalEvent[], taskId?: string,
  { ignored, scopeRewinds } = workerLaunchRefunds(effective, taskId)): Map<string, JournalEvent> {
  const pending = new Map<string, JournalEvent>();
  for (const row of effective) {
    const id = row.taskId;
    if (!id || (taskId !== undefined && id !== taskId) || ignored.has(row) || scopeRewinds.has(row)) continue;
    if (row.event === "consult-verdict" && row.data.action === "reroute") {
      pending.set(id, row);
    } else {
      const verdict = pending.get(id);
      // The next dispatch enacts the reroute even in a journal without launch or result rows.
      if (verdict && (row.event === "task-dispatch" || resetsRetryBan(history, row, verdict)
        || (row.event === "task-approved" && row.data.release === ATTEMPT_CAP_RELEASE))) pending.delete(id);
    }
  }
  return pending;
}

export function pendingConsultReroute(events: JournalEvent[], taskId: string): JournalEvent | undefined {
  return pendingConsultReroutes(events, effectiveEvents(events), taskId).get(taskId);
}

// Fail-closed shape for a dispatched assignment (journal.ts:75-90 posture): a malformed assignment in
// one dispatch degrades that single task toward today's behavior — counts toward attempts, contributes
// nothing to tried, poisons only lastAssignment — never crashes resume, never poisons other tasks.
export const DispatchAssignmentSchema = z.object({
  adapter: z.string(),
  model: z.string(),
  channel: z.enum(["sub", "api"]),
  tier: z.enum(TIERS),
});

// OBS-547: "authoring" is a scope red every one of whose offenders the collateral map had already
// named — a missing files[] line, not a worker quality failure. It is deliberately absent from the
// routing profile's QUALITY_FAIL_PARKS (route/profile.ts): the channel did nothing wrong.
export const PARK_KINDS = ["human-gate", "ladder-exhausted", "attempt-cap", "gate-fail", "quota",
  "reroute-exhausted", "setup", "stall", "merge-conflict", "tip-moved", "infra", "dispatch",
  "authoring", "scope-request", "diff-cap"] as const;
export type ParkKind = (typeof PARK_KINDS)[number];
// v1.85 T3: "repair" is a third dispatch mode beside the v1.29 session pair — a fix-only attempt that
// carries the failing findings and the diff CONTENT of the work already landed, instead of re-buying
// ~20m of onboarding to rediscover them (62 of 68 measured re-dispatches were fresh).
export const RETRY_MODES = ["resume", "fresh", "repair"] as const;
export type RetryMode = (typeof RETRY_MODES)[number];

// OBS-548: "dead-channel" is the fourth conflation OBS-53 opened, named. The dead-channel fast-kill
// concludes a worker while the rolling stall window still has most of its time left, so labelling it
// stall-timeout points every downstream reader — the repair brief, the consult — at a mechanism that
// cannot have fired.
export const WORKER_RESULT_CAUSES = ["provider-death", "dead-channel", "stall-timeout", "hard-timeout", "malformed-trailer", "clean-exit-no-trailer", "startup-failure"] as const;
export type WorkerResultCause = (typeof WORKER_RESULT_CAUSES)[number];

// Status consumes the routing profile's existing quality split directly: verified park kinds classify
// to 0, while availability/recovery noise classifies to null. Keep the synthetic row here at the
// run↔route seam so presentation code never grows a second list of "bad" park kinds.
export function isQualityFailureParkKind(kind: ParkKind): boolean {
  return classify({
    shape: "", adapter: "-", model: "-", channel: "-", attempts: 0,
    outcome: "human", durationMs: 0, parkKind: kind,
  }) === 0;
}

const startsEngagement = (row: JournalEvent) => row.event === "run-start" || row.event === "run-resume";

/** A stop before dispatch leaves no new attempt. The order of the durable rows is
 * the evidence, including for journals whose failure still carries an infra label. */
export function stoppedBeforeDispatch(
  events: readonly JournalEvent[], failure: Pick<JournalEvent, "event" | "taskId">, at = events.length,
): boolean {
  if (failure.event !== "task-failed" || !failure.taskId) return false;
  let cause: unknown;
  for (let i = at - 1; i >= 0; i--) {
    const row = events[i];
    if (!row) continue;
    if (startsEngagement(row)) return cause === "deliberate";
    if (row.event === "run-end") return false;
    if (row.event === "task-dispatch" && row.taskId === failure.taskId) return false;
    if (row.event === "exit-cause") cause ??= row.data?.cause;
  }
  return false;
}

/** A retry releases the stop's failure row. Keep the earlier status rows so
 * replay can recover the state that was in force before the stopped dispatch. */
export function replayStoppedFailures(events: readonly JournalEvent[], retryFailed = false) {
  const pending = new Map<string, JournalEvent[]>();
  const reopened = new Set<JournalEvent>();
  const retry = () => {
    for (const stops of pending.values()) for (const row of stops) reopened.add(row);
    pending.clear();
  };
  for (const [index, row] of events.entries()) {
    if (row.event === "run-resume" && row.data.retryFailed === true) retry();
    if (!row.taskId) continue;
    if (stoppedBeforeDispatch(events, row, index)) {
      const prior = pending.get(row.taskId);
      if (prior) prior.push(row);
      else pending.set(row.taskId, [row]);
    } else if (["task-dispatch", "task-done", "task-human", "task-failed", TASK_REMOVED_EVENT].includes(row.event)) {
      pending.delete(row.taskId);
    }
  }
  if (retryFailed) retry();
  return { pending, reopened };
}

// OBS-206: ONE classification rule, called at write time by the daemon's failure handler and at read
// time by `resume --retry-failed`, so the two can never drift and a label written by an older binary
// can never outvote the evidence sitting in the same journal. `taskEvents` is this task's events up to
// (not including) the failure. The gate evidence is scoped to the CURRENT attempt: a whole-history
// scan asks "did this task EVER fail a gate", which mislabels an infra death as a verified failure for
// any task that ever failed one gate — and, since only "dispatch" is retryable, locks it out forever.
export function classifyTaskFailure(taskEvents: JournalEvent[]): ParkKind {
  taskEvents = workerRoutingEvents(taskEvents);
  let dispatchIdx = -1;
  for (let i = taskEvents.length - 1; i >= 0; i--) {
    if (taskEvents[i]!.event === "task-dispatch") { dispatchIdx = i; break; }
  }
  if (dispatchIdx < 0) return "infra"; // never dispatched — nothing to retry
  return taskEvents.slice(dispatchIdx + 1)
    .some((e) => e.event === "gate-result" && e.data.pass === false) ? "gate-fail" : "dispatch";
}

// The newest terminal event owns the cause. Unknown/malformed kinds fail toward undefined so a
// task-failed row keeps the legacy red treatment instead of being mistaken for recoverable noise.
export function recordedTaskFailureKind(
  events: JournalEvent[], taskId: string, reopened?: ReadonlySet<JournalEvent>,
): ParkKind | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.taskId !== taskId || (e.event !== "task-human" && e.event !== "task-failed") || reopened?.has(e)) continue;
    // A park kind is a daemon DECISION and is read exactly as recorded. A failure kind is a
    // CLASSIFICATION over evidence that is still in this journal, so it is re-derived (OBS-206) —
    // recomputation agrees with every correctly-written label and repairs the wrong ones in place.
    if (e.event === "task-failed") {
      return stoppedBeforeDispatch(events, e, i) ? "dispatch"
        : classifyTaskFailure(events.slice(0, i).filter((x) => x.taskId === taskId));
    }
    return typeof e.data.kind === "string" && (PARK_KINDS as readonly string[]).includes(e.data.kind)
      ? e.data.kind as ParkKind
      : undefined;
  }
  return undefined;
}

// OBS-1109: the `source` a resume harvest stamps on its worker-result and worker-result-harvested rows.
export const RESUME_HARVEST_SOURCE = "resume" as const;
export interface InterruptedAttempt {
  attempt: number;
  /** The producing dispatch's own assignment — the author the harvested work is gated under. */
  assignment: Assignment;
  /** Owned evidence still to read: nothing of this attempt's harvest is recorded yet. */
  launch?: { nonce: string; dispatchScript: string; slot: { id: string; name: string; cwd: string } };
  /** A worker-result with no harvest row after it: finish that record. `reaped` only when a resume wrote
   *  it — a resume records the result after its owned-process cleanup; a live daemon records it BEFORE
   *  handling a failed reap, so its result alone never proves cleanup and `launch` must be reaped again. */
  result?: { finished: boolean; summary: string; reaped: boolean };
  // Neither: an earlier resume recorded the whole harvest — gate it, never record it twice.
}
// Any harvest row — a live daemon's no-trailer synthesis or a resume's — means the attempt's result is
// on record: whichever daemon died after it, the next resume gates that record and never redispatches.
const isHarvested = (e: JournalEvent): boolean => e.event === "worker-result-harvested";
// Free reroutes reuse the attempt number. Only the suspect record for this dispatch and
// its own worker-launch can refund it or close its interrupted harvest.
function suspectClosesDispatch(suspect: JournalEvent, dispatch: JournalEvent, channel: string, launch?: JournalEvent): boolean {
  return suspect.event === "channel-suspect" && suspect.data.channel === channel
    && Number.isInteger(dispatch.data.attempt) && suspect.data.attempt === dispatch.data.attempt
    && Number.isInteger(dispatch.data.workerDispatchOrdinal) && suspect.data.workerDispatchOrdinal === dispatch.data.workerDispatchOrdinal
    && typeof launch?.data.nonce === "string" && launch.data.nonce.length > 0 && suspect.data.nonce === launch.data.nonce;
}
const newestDispatch = (rows: JournalEvent[]) => {
  const at = rows.map((e) => e.event).lastIndexOf("task-dispatch");
  if (at < 0) return undefined;
  const assignment = DispatchAssignmentSchema.safeParse(rows[at]!.data.assignment);
  return { dispatch: rows[at]!, since: rows.slice(at + 1), assignment: assignment.success ? assignment.data : undefined };
};
// OBS-1109: the author of a harvested attempt. It holds through every gate result, park or release
// recorded on that harvest — only a newer dispatch (new work, new author) ends it.
export function resumeHarvestAuthor(events: JournalEvent[], taskId: string): Assignment | undefined {
  const newest = newestDispatch(workerRoutingEvents(effectiveEvents(events), taskId));
  return newest?.since.some(isHarvested) ? newest.assignment : undefined;
}
// OBS-1109: the newest dispatch of a task that no result, verdict or decision has closed yet — the
// attempt a dead daemon left between worker-launch and worker-result. Only a launch row that recorded
// its nonce and dispatch script is owned evidence; a legacy launch (or none) stays on the ordinary path.
export function interruptedAttempt(events: JournalEvent[], taskId: string): InterruptedAttempt | undefined {
  const newest = newestDispatch(effectiveEvents(events).filter((e) => e.taskId === taskId));
  if (!newest) return undefined;
  const { dispatch, since, assignment } = newest;
  // A declined harvest is on the ordinary recovery path: its pane is no longer evidence to spare.
  if (workerLaunchRefunds([dispatch, ...since], taskId).dispositions.size
    || since.some((e) => ["gate-result", "task-done", "task-failed", "task-human", "task-approved", "resume-harvest-declined"].includes(e.event))) return undefined;
  const attempt = dispatch.data.attempt;
  if (!assignment || !Number.isInteger(attempt)) return undefined; // no recorded author, no harvest
  const base = { attempt: attempt as number, assignment };
  let launched: JournalEvent | undefined;
  for (const row of since) {
    if (row.event === "worker-launch" && row.data.attempt === attempt) launched = row;
  }
  if (since.some(isHarvested)) return base;
  const slot = launched?.data.slot as Record<string, unknown> | undefined;
  const launch = typeof launched?.data.nonce === "string" && typeof launched.data.dispatchScript === "string"
    && typeof slot?.id === "string" && typeof slot.name === "string" && typeof slot.cwd === "string"
    ? { nonce: launched.data.nonce, dispatchScript: launched.data.dispatchScript, slot: { id: slot.id, name: slot.name, cwd: slot.cwd } }
    : undefined;
  // A worker-result with no verdict after it — a live daemon's, or a resume harvest's torn off before
  // its harvest row — is a finished attempt whose gating never happened: finish its record, never redispatch.
  const resulted = since.find((e) => e.event === "worker-result");
  if (resulted) {
    return { ...base, ...(launch ? { launch } : {}), result: {
      finished: resulted.data.finished === true,
      summary: typeof resulted.data.summary === "string" ? resulted.data.summary : "",
      reaped: resulted.data.source === RESUME_HARVEST_SOURCE,
    } };
  }
  return launch ? { ...base, launch } : undefined;
}

// Runs can end and later resume in the same journal. The newest lifecycle marker decides whether
// an unresolved task is still recoverable by this live daemon or belongs to an ended run.
/**
 * The crash a FATAL run-end records, when it closes the newest engagement: `<phase> failed: <error>`.
 * A later run-start or run-resume supersedes it; a normal run-end is no crash.
 */
export function fatalRunEndCause(events: readonly JournalEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.event === "run-start" || e.event === "run-resume") return undefined;
    if (e.event !== "run-end") continue;
    if (e.data.fatal !== true) return undefined;
    // Display text only: terminal controls in a recorded error (OSC title, CSI clear) print escaped,
    // never executed, and the journal row keeps the raw bytes.
    const shown = (v: unknown) => typeof v === "string" ? visibleControls(v) : "";
    const phase = shown(e.data.phase) || "run";
    const error = shown(e.data.error);
    return `${phase} failed: ${error || "unrecorded error"}`;
  }
  return undefined;
}

/** A superseded run cannot be resumed. Only display a validated successor id. */
export function supersededByRun(events: readonly JournalEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const row = events[i]!;
    if (row.event !== "superseded") continue;
    try { return typeof row.data.by === "string" ? parseRunId(row.data.by) : "unknown"; } catch { return "unknown"; }
  }
  return undefined;
}

export function runHasEnded(events: readonly { event: string }[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!.event;
    if (event === "run-end" || event === "superseded") return true;
    if (event === "run-start" || event === "run-resume") return false;
  }
  return false;
}

// OBS-53: provider-outage signatures in dead worker output ("Unable to reach the model provider" and kin).
const PROVIDER_OUTAGE_RE = /Unable to reach the model provider|cannot reach the model provider|model provider.*(?:unavailable|unreachable)/i;

/** OBS-53: classify worker-result failures so retries and routing see the true signal, not one lumped bucket. */
export function classifyWorkerResultCause(opts: {
  output: string;
  ok: boolean;
  finished: boolean;
  exitCode: number | null;
  summary: string;
  timedOut: boolean;
  /** OBS-548: the daemon's dead-channel fast-kill ended this attempt, not the rolling stall window. */
  deadChannel?: boolean;
}): WorkerResultCause | undefined {
  if (opts.ok && opts.finished) return undefined;
  // v1.89 T7: a provider-outage signature is independent of trailer state and has its own remedy.
  if (PROVIDER_OUTAGE_RE.test(opts.output)) return "provider-death";
  // OBS-548: the fast-kill is its own mechanism and outranks every trailer-derived field below —
  // those all bottom out in stall-timeout, which is the one thing this death is NOT.
  if (opts.deadChannel) return "dead-channel";
  // A stall kill is distinguished by its timeout signal, before any trailer-derived result fields.
  if (opts.timedOut) return "stall-timeout";
  if (opts.summary === "unparseable TICKMARKR_RESULT trailer") return "malformed-trailer";
  if (!opts.finished && opts.exitCode !== null) return "clean-exit-no-trailer";
  if (!opts.finished) return "stall-timeout";
  return undefined;
}

export const TelemetryRowSchema = z.object({
  // v1.5 core — required; every old row has all eight (daemon.ts writes all eight)
  taskId: z.string(), shape: z.string(), adapter: z.string(), model: z.string(), channel: z.string(),
  attempts: z.number(), outcome: z.enum(["done", "failed", "human"]), durationMs: z.number(),
  // v1.6 additive (TEL-01/02) — OPTIONAL: a v1.5 row parses with these === undefined ("unobserved"),
  // never false/0. Phase 12 readers must branch on === true / === false; `?? false` is the poisoning bug.
  firstAttemptOk: z.boolean().optional(),
  gateFails: z.number().optional(),
  consults: z.number().optional(),
  parkKind: z.enum(PARK_KINDS).optional(),
  // v1.7 additive (SPEND-02) — OPTIONAL: absent = unmetered, never 0. .catch(undefined): a MALFORMED
  // tokens sub-object degrades to unmetered instead of safeParse-dropping the whole row — a metering
  // bug must never remove a row from profile derivation (that would let metering perturb routing).
  tokens: TokenUsageSchema.optional().catch(undefined),
  // v1.7 (SPEND-02): count of attempts that produced a usage record. Present IFF tokens is present.
  // meteredAttempts < attempts ⇒ tokens is a FLOOR (partially metered task) — Phase 18 must label it,
  // never print it as a total. Absent ⇒ the row is unmetered entirely.
  meteredAttempts: z.number().int().positive().optional().catch(undefined),
  // v1.8 additive (TEL-05) — OPTIONAL, z.literal(true) so `false` is UNREPRESENTABLE: absent = "no
  // mid-task quota failover observed" (never false), present = attributed to the channel throttled
  // away FROM. Phase 26 ROUTE-12 (utilization axis) consumes this; only the if(next) branch writes it.
  quotaFailover: z.literal(true).optional(),
  // v1.13 additive (ROUTE-18) — OPTIONAL, z.literal(true) so `false` is UNREPRESENTABLE: absent = "no
  // overrun observed" (never false), present = the channel burned a window without emitting a trailer
  // (worker-result ok:false, finished:false — no-trailer timeout OR trailer-less crash-exit). Written
  // only at the daemon's !finished site (after the quota check, quota-disjoint); 48-01's ProfileRow
  // (src/route/profile.ts) consumes the field-name contract `overrun`. Mirrors quotaFailover exactly.
  overrun: z.literal(true).optional(),
  // v1.29 additive: mode of the attempt represented by this row. Absent on old telemetry.
  retryMode: z.enum(RETRY_MODES).optional(),
  // v1.46 additive (T5): gate-signal quality for routing hygiene — OPTIONAL, absent = legacy (0.25 at fold).
  signalQuality: z.union([z.literal(0), z.literal(0.25), z.literal(0.5), z.literal(0.75), z.literal(1)]).optional(),
  signalBasis: z.enum(["proved", "review-agree", "judge-only", "legacy", "vacuous", "skipped"]).optional(),
  // OBS-132 additive judge invocation rows. Absent means the legacy per-task row. Judge rows reuse the
  // required v1.5 envelope so per-run raw readers stay source-compatible, while readAllTelemetry filters
  // them before profile derivation: verdict production must be observable without becoming worker reward.
  kind: z.literal("judge").optional(),
  judgeOutcome: z.enum(["parseable", "unparseable"]).optional(),
});
export type TelemetryRow = z.infer<typeof TelemetryRowSchema>;

export interface JudgeInvocationEvidence {
  taskId: string;
  channel: string;
  outcome: "done" | "failed";
  judgeOutcome: "parseable" | "unparseable";
  durationMs: number;
  transcript?: string;
}

interface JudgePersistenceContext {
  invocations: JudgeInvocationEvidence[];
  written: boolean;
}

const judgePersistence = new AsyncLocalStorage<JudgePersistenceContext>();

// run-gates scopes this context around the existing daemon onGate callback. Journal.append therefore
// remains the sole persistence boundary: it can enrich the existing judge-retry row and write invocation
// telemetry without requiring a parallel daemon callback or changing healthy gate-result payloads.
export function withJudgeInvocationEvidence<T>(
  invocations: JudgeInvocationEvidence[],
  persist: () => Promise<T>,
): Promise<T> {
  return judgePersistence.run({ invocations, written: false }, persist);
}

// v1.46 T5 (Sol signal telemetry): gate-result rows carry explicit signalQuality so future defect windows
// are identifiable without forensics. Basis is the provenance claim; quality is the dyadic h-fold weight.
export const SIGNAL_BASIS = ["proved", "review-agree", "judge-only", "legacy", "vacuous", "skipped"] as const;
export type SignalBasis = (typeof SIGNAL_BASIS)[number];

export const SIGNAL_QUALITY: Record<SignalBasis, 0 | 0.25 | 0.5 | 0.75 | 1> = {
  proved: 1,
  "review-agree": 0.75,
  "judge-only": 0.5,
  legacy: 0.25,
  vacuous: 0,
  skipped: 0,
};

export function signalQualityFromBasis(basis: SignalBasis): 0 | 0.25 | 0.5 | 0.75 | 1 {
  return SIGNAL_QUALITY[basis];
}

export function deriveSignalBasis(
  gate: string, pass: boolean, details: string, meta: Record<string, unknown> = {},
): SignalBasis {
  if (meta.skipped === true) return "skipped";
  if (meta.unparseable === true) return "vacuous";
  if (gate === "acceptance") return "judge-only";
  if (gate === "review") return pass ? "review-agree" : "vacuous";
  if (gate === "test" || gate === "build") {
    if (!pass) return "vacuous";
    if (/no test files|0 tests|tests\s+0\s/i.test(details)) return "vacuous";
    return "proved";
  }
  return pass ? "proved" : "vacuous";
}

// The canonical gate-result journal payload — daemon should spread this into append("gate-result", …).
export function gateResultJournalData(
  gate: string, pass: boolean, details: string, meta: Record<string, unknown> = {},
): { gate: string; pass: boolean; details: string; signalBasis: SignalBasis; signalQuality: number } & Record<string, unknown> {
  const signalBasis = deriveSignalBasis(gate, pass, details, meta);
  return { gate, pass, details, ...meta, signalBasis, signalQuality: signalQualityFromBasis(signalBasis) };
}

// T3 (Sol #2 / Fable F2) + OBS-978: one canonical engagement identity, shared by status, plan, the operator
// fold AND resume. The run-start event records graphDefinitionHash (over compiled task definitions only — see
// graph.graphDefinitionHash); each audited graph-rehash row (resume --graph-changed) then moves the identity to
// its `to`, so the recorded hash is the last audited rehash, else run-start. A row is audited when its `from`
// names the identity it replaced, or the run-start one (all pre-OBS-978 daemons wrote). Row 581 pairs a
// removal rehash with its preceding tombstones to bind the target even when older approval audits are missing.
// A rehash without either proof leaves the journal unbound until a release from null. Unbound and
// mismatch are both not-comparable — status renders the notice either way; resume refuses either way and
// distinguishes the reason only for its message and the --graph-changed release event.
export function recordedGraphDefinitionHash(events: JournalEvent[]): string | undefined {
  const start = events.find((e) => e.event === "run-start");
  if (!start) return undefined;
  const origin = typeof start.data.graphDefinitionHash === "string" ? start.data.graphDefinitionHash : null;
  let recorded = origin;
  const removalRehashes = removalTransitions(events).published;
  // Legacy audits can disappear with their approvals. A daemon admission
  // keeps its exact predecessor until a withdrawal publishes the new hash.
  const decisions = foldDecisions(events);
  const granted = new Set<string>();
  const withdrawn = new Set<number>();
  const legacyWithdrawals = new Map<number, string>();
  const admitted = new Map<unknown, string | undefined>();
  const compensated = new Set<unknown>();
  for (const [index, e] of events.entries()) {
    if (e.event !== "task-approved" || e.data.amendment === undefined) continue;
    const line = physicalLine(events, index);
    if (decisions.effective.has(line)) granted.add(`${e.taskId}\0${e.ts}`);
    else if (decisions.refused.has(line) || decisions.open.some((row) => row.line === line && row.stale !== undefined)) {
      withdrawn.add(line);
      if (hasAdjacentScopeAudit(events, e)) legacyWithdrawals.set(line, `${e.taskId}\0${e.ts}`);
    }
  }
  // An older grant can be part of a later admission's predecessor. Removing
  // its audit retroactively would break that exact backlink.
  if (legacyWithdrawals.size) for (const [index, audit] of events.entries()) {
    if (!scopeAdmissionApproval(events, audit, index)) continue;
    const effective = effectiveDecisions(events.slice(0, index));
    for (const [line, key] of legacyWithdrawals) {
      if (effective.has(line)) granted.add(key);
    }
  }
  for (const [index, e] of events.entries()) {
    if (e.event === SCOPE_REVERTED) {
      const { lines, from, to } = e.data;
      recorded = from === recorded && typeof to === "string" && Array.isArray(lines) && lines.length
        && lines.every((line) => withdrawn.has(line)) ? to : null;
      continue;
    }
    if (e.event !== "graph-rehash") continue;
    if (admissionAudit(e)) {
      const approval = scopeAdmissionApproval(events, e, index);
      const line = e.data.admissionLine;
      if (approval && !admitted.has(line) && e.data.from === recorded && typeof e.data.to === "string") {
        admitted.set(line, e.taskId);
        recorded = e.data.to;
      } else recorded = null;
      continue;
    }
    if (e.data.source === "scope-refusal") {
      const { lines, from, to } = e.data;
      const line = Array.isArray(lines) && lines.length === 1 ? lines[0] : undefined;
      if (from === recorded && typeof to === "string" && e.taskId && admitted.get(line) === e.taskId
          && withdrawn.has(line) && !compensated.has(line)) {
        recorded = to;
        compensated.add(line);
      } else recorded = null;
      continue;
    }
    if (e.data.source === "approval" && !granted.has(`${e.taskId}\0${String(e.data.approval)}`)) continue;
    const audited = e.data.from === recorded || e.data.from === origin || removalRehashes.has(index);
    recorded = audited && typeof e.data.to === "string" ? e.data.to : null;
  }
  return recorded ?? undefined;
}

/**
 * OBS-1073 residual: the `--graph-changed` release belongs to the ENGAGEMENT, not to the launch call. The
 * daemon writes it on the run-resume row; every replay that runs inside that engagement from another
 * process (the approve CLI) reads it back here. Without it the first in-run approval after a released
 * launch re-ran the whole-graph asserts the launch had waived and killed the daemon (v2.5.7 run …152220).
 */
export function engagementReleased(events: JournalEvent[]): boolean {
  const engagement = events.filter((e) => e.event === "run-start" || e.event === "run-resume").at(-1);
  return engagement?.data.graphChanged === true;
}

/** The run's own graph.json — copied by the daemon at a fresh start only (resume never re-snapshots), so it holds
 * the definitions the run STARTED on, not those of a later --graph-changed engagement (row 339, D-2181). */
export function snapshotDefinitions(runDir: string): Map<string, string> {
  const path = join(runDir, "graph.json");
  if (!existsSync(path)) return new Map();
  const snapshot = JSON.parse(readFileSync(path, "utf8")) as { tasks?: Task[] };
  return new Map((snapshot.tasks ?? []).map((t) => [t.id, taskDefinitionFingerprint(t)]));
}

/** Use the same definition bytes as graphDefinitionHash, independent of siblings and spec metadata. */
export function scopeDefinitionHash(task: Task): string {
  const { status: _status, evidence: _evidence, ...definition } = task;
  return createHash("sha256").update(JSON.stringify(definition)).digest("hex").slice(0, 16);
}

/** An approval is the durable authority; graph.json is only its materialized projection. */
export const ScopeAmendmentSchema = z.object({
  from: z.string(), to: z.string(), beforeFiles: z.array(z.string()), files: z.array(z.string()),
  parkLine: z.number().int().positive(),
  taskHashes: z.object({ from: z.string(), to: z.string() }).optional(),
  /** OBS-1073: the amended task's definition minus files[] at approval; absent on rows older than v2.5.7. */
  definition: z.string().optional(),
});

function deferredScopeAmendment(row: JournalEvent) {
  if (row.event !== "task-approved" || row.data.via !== "cli" || row.data.deferred !== true
      || (row.data.release !== REVIEW_UPHELD_RELEASE && row.data.release !== RECHECK_RELEASE)) return;
  const parsed = ScopeAmendmentSchema.safeParse(row.data.amendment);
  if (parsed.success && parsed.data.definition && parsed.data.taskHashes
      && recordedBinding(row.data.park)?.line === parsed.data.parkLine) return parsed.data;
}

const admissionAudit = (row: JournalEvent) =>
  row.event === "graph-rehash" && row.data.source === "approval" && Number.isSafeInteger(row.data.admissionLine);

/** Resolve the audit to its physical approval, even when another approval shares its timestamp. */
export function scopeAdmissionApproval(events: readonly JournalEvent[], audit: JournalEvent, before = events.length): JournalEvent | undefined {
  if (!admissionAudit(audit)) return;
  const approval = events.find((row, index) => index < before && physicalLine(events, index) === audit.data.admissionLine);
  if (approval && approval.taskId === audit.taskId && approval.ts === audit.data.approval
      && approval.data.by === audit.data.by && deferredScopeAmendment(approval)) return approval;
}

export function pendingScopeGrants(events: JournalEvent[]): JournalEvent[] {
  if (!events.some(deferredScopeAmendment)) return [];
  const admitted = new Set(events.map((row) => scopeAdmissionApproval(events, row)));
  return [...foldDecisions(events).pending.values()].map(({ row }) => row)
    .filter((row) => deferredScopeAmendment(row) && !admitted.has(row));
}

export function pendingScopeGrantLines(events: JournalEvent[]): string[] {
  return pendingScopeGrants(events).map((row) => {
    const { files, beforeFiles } = deferredScopeAmendment(row)!;
    return `${row.taskId}: pending scope grant — ${files.filter((file) => !beforeFiles.includes(file)).join(", ")}`;
  });
}

/** The per-task binding survives intervening admissions on other tasks. */
export function projectScopeGrant(task: Task, approval: JournalEvent, reverse = false): Task | undefined {
  const grant = deferredScopeAmendment(approval);
  if (!grant || task.id !== approval.taskId || taskDefinitionFingerprint(task) !== grant.definition
      || scopeDefinitionHash(task) !== (reverse ? grant.taskHashes?.to : grant.taskHashes?.from)) return;
  const projected = { ...task, files: reverse ? grant.beforeFiles : grant.files };
  if (scopeDefinitionHash(projected) === (reverse ? grant.taskHashes?.from : grant.taskHashes?.to)) return projected;
}

export function admitScopeGrant(graph: RunGraph, journal: Journal, approval: JournalEvent): RunGraph | undefined {
  const events = journal.read();
  const decision = approval.taskId === undefined ? undefined : foldDecisions(events).pending.get(approval.taskId);
  if (!decision || physicalLine(events, decision.index) !== physicalLine([approval], 0) || decision.row.ts !== approval.ts) return;
  const task = graph.tasks.find((candidate) => candidate.id === decision.row.taskId);
  const projected = task && projectScopeGrant(task, decision.row);
  const from = graphDefinitionHash(graph);
  if (!projected || recordedGraphDefinitionHash(events) !== from) return;
  const result = { ...graph, tasks: graph.tasks.map((candidate) => candidate === task ? projected : candidate) };
  journal.append("graph-rehash", task.id, {
    from, to: graphDefinitionHash(result), source: "approval", approval: decision.row.ts,
    admissionLine: physicalLine(events, decision.index), by: decision.row.data.by,
  });
  return result;
}

/**
 * `release` is the operator's audited `--graph-changed`. `approvedDefinitions` supplies, per amended task,
 * the definition fingerprint the amendment was granted against when the row itself carries none (rows
 * older than v2.5.7): the caller reads it from the run's materialized graph snapshot.
 */
export function replayScopeAmendments(graph: RunGraph, events: JournalEvent[], release = false, approvedDefinitions: ReadonlyMap<string, string> = new Map()): RunGraph {
  return projectScopeAmendments(graph, events, release ? "recompile" : "replay", approvedDefinitions).graph;
}

/** Historical lapses still retire the grants they named. New releases audit incorporation instead. */
export const SCOPE_LAPSE_EVENT = "scope-amendment-lapsed";
const lapseKey = (taskId: string | undefined, park: unknown): string => `${taskId}\0${String(park)}`;
const IncorporatedScopeSchema = z.array(z.object({ taskId: z.string(), park: z.number().int().positive() }));
type IncorporatedScope = z.infer<typeof IncorporatedScopeSchema>;

function scopeGrants(events: JournalEvent[]) {
  const lapsed = new Set(events.filter((e) => e.event === SCOPE_LAPSE_EVENT).map((e) => lapseKey(e.taskId, e.data.park)));
  const incorporated = new Set<string>();
  const { published } = removalTransitions(events);
  for (const index of published) {
    const row = events[index]!;
    if (row.data.releaseComplete !== true || typeof row.data.releaseKey !== "string") continue;
    const parsed = IncorporatedScopeSchema.safeParse(row.data.incorporatedScope);
    if (parsed.success) for (const { taskId, park } of parsed.data) incorporated.add(lapseKey(taskId, park));
  }
  const admissions = new Map(events.flatMap((audit, index) => {
    const approval = scopeAdmissionApproval(events, audit, index);
    return approval ? [[approval, { audit, index }] as const] : [];
  }));
  return decisionEvents(events, "current").filter((event) => event.event === "task-approved" && event.data.amendment !== undefined
      && (event.data.deferred !== true || admissions.has(event)))
    .map((event) => {
      const amendment = ScopeAmendmentSchema.parse(event.data.amendment);
      const admission = admissions.get(event);
      return {
        event, index: admission?.index ?? events.indexOf(event),
        amendment: admission ? ScopeAmendmentSchema.parse({ ...amendment, from: admission.audit.data.from, to: admission.audit.data.to }) : amendment,
      };
    })
    .sort((a, b) => a.index - b.index)
    .filter(({ event, amendment }) => !lapsed.has(lapseKey(event.taskId, amendment.parkLine)))
    .map((grant) => ({ ...grant, incorporated: incorporated.has(lapseKey(grant.event.taskId, grant.amendment.parkLine)) }));
}

/**
 * A refusal can outlive the write that removes its grant. Recover only that interrupted
 * write. A subsequent park, completed run or released graph owns its definition, even
 * when an operator later compiles the very same files[] as an old grant.
 */
function rewindRefusedScope(graph: RunGraph, events: JournalEvent[]) {
  const decisions = foldDecisions(events);
  const stale = new Set(decisions.open.filter((row) => row.stale !== undefined).map((row) => row.line));
  const reverted: number[] = [];
  if (!decisions.refused.size && !stale.size) return { graph, reverted };

  const loaded = graphDefinitionHash(graph);
  let result = graph;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.event !== "task-approved" || !event.taskId || !event.data.amendment) continue;
    const line = physicalLine(events, index);
    if (!decisions.refused.has(line) && !stale.has(line)) continue;
    const parsed = ScopeAmendmentSchema.safeParse(event.data.amendment);
    if (!parsed.success || !hasAdjacentScopeAudit(events, event)) continue;
    const grant = parsed.data;
    const task = result.tasks.find((candidate) => candidate.id === event.taskId);
    if (!task || JSON.stringify(task.files) !== JSON.stringify(grant.files)
        || (grant.definition !== undefined && grant.definition !== taskDefinitionFingerprint(task))) continue;

    // The adjacent audit must continue the recorded chain at the physical approval.
    // The fingerprint plus the ordered files are the task's complete definition. They
    // survive sibling edits, but an incorporation transfers ownership to the new spec.
    const restored = { ...task, files: grant.beforeFiles };
    if (grant.taskHashes && (scopeDefinitionHash(task) !== grant.taskHashes.to || scopeDefinitionHash(restored) !== grant.taskHashes.from)) continue;
    if (recordedGraphDefinitionHash(events.slice(0, index)) !== grant.from
        || recordedGraphDefinitionHash(events.slice(0, index + 2)) !== grant.to) continue;
    const after = events.slice(index + 2);
    const refusal = after.findIndex((row) => row.event === APPROVAL_REFUSED && row.taskId === event.taskId
      && (!Array.isArray(row.data.lines) || row.data.lines.includes(line)));
    if (refusal >= 0) {
      if (after[refusal]!.data.graphChanged === true) continue;
      if (after.slice(refusal + 1).some((row) => (row.event === "task-human" && row.taskId === event.taskId)
        || (row.event === "run-end" && row.data.fatal !== true) || (row.event === "run-resume" && row.data.graphChanged === true)
        || (row.event === "graph-rehash" && row.data.source !== "scope-refusal"))) continue;
    }
    if (after.some((row) => row.event === "graph-rehash" && row.data.releaseComplete === true
      && IncorporatedScopeSchema.safeParse(row.data.incorporatedScope).data?.some((item) =>
        item.taskId === event.taskId && item.park === grant.parkLine))) continue;

    // A newer park makes a grant stale without changing graph bytes. Read the
    // last graph transition before refusal, including any sibling withdrawal.
    const before = refusal < 0 ? events : events.slice(0, index + 2 + refusal);
    const audit = lastIndexWhere(before, (row) => row.event === "graph-rehash"
      || row.event === SCOPE_REVERTED || row.event === APPROVAL_REFUSED);
    const recorded = recordedGraphDefinitionHash(before.slice(0, audit + 1));
    const current = graphDefinitionHash(result);
    if (loaded !== recorded && current !== recorded) {
      // The CLI can sync a second grant before saving its graph. Only accept
      // a prefix if every remaining link takes it to the recorded revision.
      const projected = replayScopeSuccessors(graph, before, index + 1, grant.to);
      if (!projected || graphDefinitionHash(projected) !== recorded) continue;
    }
    const prior = { ...result, tasks: result.tasks.map((candidate) => candidate === task ? restored : candidate) };
    if (current === grant.to) {
      if (graphDefinitionHash(prior) !== grant.from) continue;
    } else if (!grant.taskHashes && !grant.definition) continue;
    if (current !== grant.to || current !== recorded || current === recordedGraphDefinitionHash(events)) reverted.push(line);
    result = prior;
  }
  return { graph: result, reverted };
}

/** Finish journal-first writes and compensate admitted grants whose authority was withdrawn.
 * The recorded hash is the authority to rewind. A recompiled graph goes through release instead. */
function projectDeferredScope(graph: RunGraph, events: JournalEvent[]) {
  let result = graph;
  const rows: JournalEvent[] = [];
  if (!events.some(admissionAudit)) return { graph, rows };
  const recorded = recordedGraphDefinitionHash(events);
  let current = graphDefinitionHash(graph);
  const decisions = foldDecisions(events);
  const withdrawn = new Set([...decisions.refused, ...decisions.open.filter((row) => row.stale !== undefined).map((row) => row.line)]);
  const admissions = new Map<number, JournalEvent>();
  const compensated = new Set<number>();
  const writes: { audit: JournalEvent; change: JournalEvent; reverse: boolean }[] = [];
  for (const [index, audit] of events.entries()) {
    const approval = scopeAdmissionApproval(events, audit, index);
    if (approval) admissions.set(Number(audit.data.admissionLine), approval);
    const line = audit.event === "graph-rehash" && audit.data.source === "scope-refusal" && Array.isArray(audit.data.lines)
      ? Number(audit.data.lines[0]) : undefined;
    const compensation = line === undefined ? undefined : admissions.get(line);
    const validCompensation = compensation && compensation.taskId === audit.taskId && line !== undefined && withdrawn.has(line);
    if (validCompensation) compensated.add(line);
    // A later park or lifecycle proves the withdrawal's file write finished.
    // Matching its old input after that point can be a new operator revision.
    const finished = validCompensation && events.slice(index + 1).some((row) =>
      row.event === "task-human" && row.taskId === audit.taskId
      || row.event === "run-resume" || row.event === "run-end" && row.data.fatal !== true);
    const change = approval ?? (validCompensation && !finished ? compensation : undefined);
    if (change) writes.push({ audit, change, reverse: compensation !== undefined });
  }
  // A withdrawal can return to a hash used earlier in the run. Start at its
  // latest matching backlink so an already withdrawn grant is never replayed.
  const start = lastIndexWhere(writes, ({ audit }) => audit.data.from === current);
  if (start >= 0) for (const { audit, change, reverse } of writes.slice(start)) {
    if (current === recorded || current !== audit.data.from) break;
    const projected = apply(result, change, reverse);
    const to = projected && graphDefinitionHash(projected);
    if (!projected || to === undefined || to !== audit.data.to) break;
    result = projected;
    current = to;
  }
  // An approval can be refused after its audit but before its graph write.
  // Finish that transition in memory, then publish just the compensating projection.
  if (current === recorded) {
    for (const [line, approval] of [...admissions].reverse()) {
      if (!withdrawn.has(line) || compensated.has(line)) continue;
      const refusal = events.find((row) => row.event === APPROVAL_REFUSED && row.taskId === approval.taskId
        && Array.isArray(row.data.lines) && row.data.lines.includes(line));
      if (refusal?.data.graphChanged === true) continue;
      const projected = apply(result, approval, true);
      if (!projected) continue;
      rows.push({ ts: "", event: "graph-rehash", taskId: approval.taskId, data: {
        source: "scope-refusal", lines: [line], from: graphDefinitionHash(result), to: graphDefinitionHash(projected),
      } });
      result = projected;
    }
  }
  return { graph: result, rows };

  function apply(input: RunGraph, approval: JournalEvent, reverse: boolean): RunGraph | undefined {
    const task = input.tasks.find((candidate) => candidate.id === approval.taskId);
    const projected = task && projectScopeGrant(task, approval, reverse);
    return projected && { ...input, tasks: input.tasks.map((candidate) => candidate === task ? projected : candidate) };
  }
}

// Only launch supplies a new spec. A live sweep or refusal in that same released
// engagement still operates on the daemon's projection of the admitted graph.
type ScopeMode = "replay" | "recompile" | "released";
function projectScopeAmendments(graph: RunGraph, events: JournalEvent[], mode: ScopeMode, approvedDefinitions: ReadonlyMap<string, string>) {
  const release = mode !== "replay";
  const deferred = mode === "recompile" ? { graph, rows: [] } : projectDeferredScope(graph, events);
  events = [...events, ...deferred.rows];
  const { graph: restored, reverted } = mode === "recompile" ? { graph, reverted: [] } : rewindRefusedScope(deferred.graph, events);
  graph = restored;
  const grants = scopeGrants(events);
  const active = grants.filter((grant) => !grant.incorporated);
  const incorporated: IncorporatedScope = [];
  const amendments = active.filter((grant) => {
    if (!release) return true;
    const { event, amendment } = grant;
    const task = graph.tasks.find((t) => t.id === event.taskId);
    const approved = amendment.definition ?? approvedDefinitions.get(event.taskId ?? "");
    const recognized = active.some((other) => other.event.taskId === event.taskId
      && [other.amendment.beforeFiles, other.amendment.files].some((files) => JSON.stringify(files) === JSON.stringify(task?.files)));
    if (task && recognized && approved === taskDefinitionFingerprint(task)) return true;
    proveCoverage(task, event, amendment.files, approved === undefined);
    incorporated.push({ taskId: task!.id, park: amendment.parkLine });
    return false;
  });
  const priorIncorporations = grants.filter((grant) => grant.incorporated);
  if (release) {
    for (const { event, amendment } of priorIncorporations) {
      proveCoverage(graph.tasks.find((t) => t.id === event.taskId), event, amendment.files);
    }
  }
  if (!amendments.length) return { graph, incorporated, survived: false, reverted, deferred };
  let result = graph;
  // Accept any materialized revision, including a fresh compilation of the original definition.
  // Undo only recognized files[] values. Everything else must still hash to the approved definition.
  const taskIds = new Set(amendments.map(({ event }) => event.taskId));
  for (const id of taskIds) {
    const history = amendments.filter(({ event }) => event.taskId === id);
    const task = result.tasks.find((t) => t.id === id);
    const original = history[0]!.amendment.beforeFiles;
    if (!task || ![original, ...history.map(({ amendment }) => amendment.files)]
      .some((files) => JSON.stringify(files) === JSON.stringify(task.files))) {
      throw new Error(`refusing scope amendment replay: ${id} files[] changed beyond the approved amendment`);
    }
    result = { ...result, tasks: result.tasks.map((t) => t.id === id ? { ...t, files: original } : t) };
  }
  // OBS-1073: `from`/`to` bind the WHOLE graph, so a later spec repair of ANOTHER task (a pin-sweep miss
  // found mid-run, D-57) makes them unmatchable forever and `--graph-changed` — applied only after this
  // replay — never reaches its own release. Under that audited release the amended task's files[]
  // recognition above still holds and the caller journals the rehash; only the whole-graph identity
  // asserts are waived. Without the release nothing changes: fail closed.
  // Row 409 (D-2187 add.100 N1, add.144): outside the release, an active grant recorded BEFORE the latest audited
  // transition (a rehash a --graph-changed resume journaled) skips the whole-graph from/to asserts: that transition
  // superseded the identity they name and its release checked the grant against its own task's definition. The
  // files[] recognition above still applies. The identity itself is the shared comparator's (never moved here).
  const transition = lastIndexWhere(events, (e) => e.event === SCOPE_REVERTED
    || e.event === "graph-rehash" && (e.data.source !== "approval" || e.data.released === true || e.data.releaseComplete === true));
  let survived = false;
  for (const { event, amendment, index } of amendments) {
    if (!release && (index < transition || reverted.length)) {
      result = { ...result, tasks: result.tasks.map((t) => t.id === event.taskId ? { ...t, files: amendment.files } : t) };
      survived = true;
      continue;
    }
    if (!release && graphDefinitionHash(result) !== amendment.from) {
      throw new Error(`refusing scope amendment replay: graph task definition changed beyond approval for ${event.taskId} — resume with --graph-changed to release it`);
    }
    result = { ...result, tasks: result.tasks.map((t) => t.id === event.taskId ? { ...t, files: amendment.files } : t) };
    if (!release && graphDefinitionHash(result) !== amendment.to) throw new Error("refusing invalid scope amendment hash");
  }
  if (release) {
    // A replay of a surviving grant must preserve every incorporated grant on the same task.
    const replayed = new Set(amendments);
    for (const { event, amendment } of grants.filter((grant) => !replayed.has(grant) && taskIds.has(grant.event.taskId))) {
      proveCoverage(result.tasks.find((t) => t.id === event.taskId), event, amendment.files);
    }
  }
  return { graph: result, incorporated, survived, reverted, deferred };
}

function proveCoverage(task: Task | undefined, approval: JournalEvent, files: string[], unrecorded = false): void {
  const matches = task?.files.length ? filesGlob(task.files) : () => false;
  // A glob entry is an authority over possible future paths too. Matching its spelling as if
  // it were a concrete file cannot establish inclusion, so require that entry explicitly.
  const unresolved = files.filter((file) => !task?.files.includes(file) && (/[\\*?[\]{}!]/u.test(file) || !matches(file)));
  if (unresolved.length || !task) {
    const evidence = unrecorded ? ` (no approved definition fingerprint for ${approval.taskId})` : "";
    throw new Error(`refusing scope amendment replay for ${approval.taskId}: unresolved approved paths ${unresolved.join(", ")}${evidence}. Fold these paths into the task's files[] in the spec, recompile, and resume with --graph-changed.`);
  }
}

export function hasAdjacentScopeAudit(events: readonly JournalEvent[], approval: JournalEvent): boolean {
  const index = events.indexOf(approval);
  const audit = index >= 0 ? events[index + 1] : undefined;
  const amendment = ScopeAmendmentSchema.safeParse(approval.data.amendment);
  return amendment.success && audit?.event === "graph-rehash" && audit.data.source === "approval"
    && audit.taskId === approval.taskId && audit.data.approval === approval.ts && audit.ts === approval.ts && audit.data.by === approval.data.by
    && audit.data.from === amendment.data.from && audit.data.to === amendment.data.to
    && physicalLine(events, index) + 1 === physicalLine(events, index + 1);
}

/** Plan the audit against one snapshot, so resume can validate its projected identity before any append. */
function planScopeAmendments(graph: RunGraph, events: JournalEvent[], definitions: ReadonlyMap<string, string>,
  auditReplay: boolean, mode: ScopeMode): { graph: RunGraph; rows: JournalEvent[]; incorporated: IncorporatedScope } {
  const { graph: result, incorporated, survived, reverted, deferred } = projectScopeAmendments(graph, events, mode, definitions);
  const rows: JournalEvent[] = [...deferred.rows];
  const folded = new Set(incorporated.map(({ taskId, park }) => lapseKey(taskId, park)));
  const approvals = scopeGrants(events).filter(({ event, amendment, incorporated: prior }) =>
    !prior && !folded.has(lapseKey(event.taskId, amendment.parkLine)));
  // Scope requests have no admission step. Preserve recovery of their
  // immediate publication when only the approval row reached disk.
  const lastRemovalRehash = [...removalTransitions(events).published].at(-1);
  for (const { event: approval, amendment, index } of approvals) {
    if (approval.data.release !== "scope-request" || (lastRemovalRehash !== undefined && index < lastRemovalRehash)) continue;
    if (!events.some((e) => e.event === "graph-rehash" && e.data.approval === approval.ts && e.taskId === approval.taskId
        && e.data.from === amendment.from && e.data.to === amendment.to)) {
      rows.push({ ts: "", event: "graph-rehash", taskId: approval.taskId, data: {
        from: amendment.from, to: amendment.to, approval: approval.ts, by: approval.data.by, source: "approval",
      } });
    }
  }
  // Row 409 (add.144): a replay that skipped a survivor's asserts never adopts an identity: its rehash is journaled
  // only onto the recorded identity, else nothing and the comparator refuses. A released one marks the transition.
  const latest = approvals.at(-1)?.event;
  if (reverted.length) {
    const from = recordedGraphDefinitionHash([...events, ...rows]);
    const to = graphDefinitionHash(result);
    if (from !== to) rows.push({ ts: "", event: SCOPE_REVERTED, data: { from: from ?? null, to, lines: reverted } });
  } else if (auditReplay && latest?.data.release === "scope-request" && !deferred.rows.length) {
    const loaded = graphDefinitionHash(deferred.graph);
    const to = graphDefinitionHash(result);
    const recorded = recordedGraphDefinitionHash([...events, ...rows]);
    if (loaded !== to && (!survived || to === recorded)) {
      rows.push({ ts: "", event: "graph-rehash", taskId: latest.taskId, data: {
        from: recorded ?? null, to, approval: latest.ts, source: "approval", replay: true,
        loaded, ...(mode !== "replay" ? { released: true } : {}),
      } });
    }
  }
  return { graph: result, rows, incorporated };
}

/** Publish/recover the audit before dispatch, even after a crash between approval and rehash. */
export function applyScopeAmendments(graph: RunGraph, journal: Journal, auditReplay = false, release = false): RunGraph {
  const plan = planScopeAmendments(graph, journal.read(), release ? snapshotDefinitions(journal.dir) : new Map(), auditReplay, release ? "released" : "replay");
  if (plan.incorporated.length) {
    throw new Error("Scope incorporation requires resume --graph-changed to publish its graph audit.");
  }
  for (const row of plan.rows) journal.append(row.event, row.taskId, row.data);
  return plan.graph;
}

/** Row 581 (D-2187 add.632): the tombstone a graph-changed resume writes for a task the loaded graph lacks. */
export const TASK_REMOVED_EVENT = "task-removed";
export const REMOVAL_SPLIT_COMPLETE = "removal-split-complete";

/** THE one reader of removed tasks: every task id a task-removed row names. */
export function removedTasks(events: readonly JournalEvent[]): Set<string> {
  return new Set(events.filter((e) => e.event === TASK_REMOVED_EVENT && e.taskId).map((e) => e.taskId!));
}

type RemovalRow = { taskId: string; data: { cause: "graph-changed"; prior: string; fingerprint: string } };
type RemovalPlan = { ok: true; rows: RemovalRow[] } | { ok: false; reason: string };

/**
 * Row 581: the closed removal table (spec v2.29.0 NOTES, REMOVAL), classified before any removal or rehash row is
 * written. Candidates are the tasks of the journal and of the run's recorded graph.json the loaded graph lacks and
 * no task-removed row names yet. A merged task (merge or task-done row) refuses, its work being on the integration
 * branch; one never dispatched is removed undispatched; any other keeps the state it last held.
 */
function classifyRemovals(events: JournalEvent[], snapshot: ReadonlyMap<string, string>, loadedIds: ReadonlySet<string>): RemovalPlan {
  const removed = removedTasks(events);
  // run-end buckets hold tasks no row names, e.g. one added by an earlier graph change and never dispatched
  const BUCKETS = ["done", "failed", "human", "pending", "blocked"] as const;
  const bucketed = events.filter((e) => e.event === "run-end")
    .flatMap((e) => BUCKETS.flatMap((k) => Array.isArray(e.data[k]) ? e.data[k] as unknown[] : []));
  const candidates = [...new Set([...events.map((e) => e.taskId), ...snapshot.keys(), ...bucketed])]
    .filter((id): id is string => typeof id === "string" && id !== "" && !loadedIds.has(id) && !removed.has(id)).sort();
  const actions = pendingApprovalActions(events);
  const history = effectiveEvents(events);
  const lastEnd = history.reduce((at, e, i) => e.event === "run-end" ? i : at, -1);
  const blocked = history[lastEnd]?.data.blocked;
  const rows: RemovalRow[] = [];
  for (const id of candidates) {
    const own = events.filter((e) => e.taskId === id);
    if (own.some((e) => e.event === "merge" || e.event === "task-done" && e.data.source !== "spec")) {
      return { ok: false, reason: `task ${id} is merged — its work is on the integration branch, so the loaded graph cannot remove it` };
    }
    let prior = "undispatched";
    if (own.some((e) => e.event === "task-dispatch")) {
      prior = "pending";
      let lastTransition = -1;
      for (const [index, e] of history.entries()) {
        if (e.taskId !== id) continue;
        if (e.event === "task-dispatch") prior = "pending";
        else if (e.event === RESUME_RELEASED_EVENT || e.event === "task-approved" && approvalAction(id, e).authority !== "inert") prior = "pending";
        else if (e.event === "task-failed") prior = "failed";
        else if (e.event === "task-human") prior = "parked";
        else if (e.event === "task-done") prior = "done";
        else continue;
        lastTransition = index;
      }
      const action = actions.get(id);
      if (action && action.authority !== "inert") prior = "pending";
      // Cleanup after run-end preserves its blocked evidence until the task transitions again.
      if (prior === "pending" && lastEnd > lastTransition && Array.isArray(blocked) && blocked.includes(id)) prior = "blocked";
    }
    // the last PROVEN definition: the newest park that recorded one, else the run-start snapshot, else unknown
    const parked = own.filter((e) => e.event === "task-human")
      .map((e) => (e.data.definition as { fingerprint?: unknown } | undefined)?.fingerprint)
      .filter((f): f is string => typeof f === "string" && f !== "").at(-1);
    rows.push({ taskId: id, data: { cause: "graph-changed", prior, fingerprint: parked ?? snapshot.get(id) ?? "unknown" } });
  }
  return { ok: true, rows };
}

type GraphRehash = { from: string | null; to: string };
type RemovalTransition = { target: string; releaseKey?: string; published?: { line: number; rehash: GraphRehash } };

/** The rehash publishes the new identity. The split checkpoint consumes it, even across run-resume. */
export function pendingRemovalTransition(events: readonly JournalEvent[]): RemovalTransition | undefined {
  return removalTransitions(events).pending;
}

function removalTransitions(events: readonly JournalEvent[]): { pending?: RemovalTransition; published: Set<number>; kept: Map<number, number> } {
  let pending: RemovalTransition | undefined;
  const published = new Set<number>();
  const kept = new Map<number, number>();
  for (const [index, row] of events.entries()) {
    if (!row.data || typeof row.data !== "object") continue;
    if (!pending?.published && row.event === TASK_REMOVED_EVENT && typeof row.data.graph === "string") {
      pending = { target: row.data.graph };
    } else if (!pending?.published && row.event === "graph-rehash" && row.data.resumeAudit === true && typeof row.data.releaseKey === "string"
      && typeof row.data.releaseTarget === "string" && pending?.releaseKey !== row.data.releaseKey) {
      pending = { target: row.data.releaseTarget, releaseKey: row.data.releaseKey };
    }
    if (pending && !pending.published && row.event === "graph-rehash" && row.data.to === pending.target
        && (pending.releaseKey === undefined || row.data.releaseComplete === true)) {
      pending.published = { line: physicalLine(events, index),
        rehash: { from: typeof row.data.from === "string" ? row.data.from : null, to: pending.target } };
      published.add(index);
    } else if (pending?.published && row.event === "graph-change-park-kept"
      && row.data.rehashLine === pending.published.line && row.data.releaseKey === pending.releaseKey
      && typeof row.data.park === "number" && row.data.park < pending.published.line
      && typeof row.data.reason === "string") {
      kept.set(index, pending.published.line);
    } else if (pending?.published && (
      (row.event === REMOVAL_SPLIT_COMPLETE && row.data.rehashLine === pending.published.line
        && row.data.releaseKey === pending.releaseKey)
      // A non-fatal run-end also proves the split ran on engines that predate the checkpoint.
      || (pending.releaseKey === undefined && row.event === "run-end" && row.data.fatal !== true)
    )) {
      pending = undefined;
    }
  }
  return { pending, published, kept };
}

/** Still-open held parks, keyed by task and valued by the physical line of the release audit. */
export function heldSplitParks(events: readonly JournalEvent[]): Map<string, number> {
  const { kept } = removalTransitions(events);
  const held = new Map<string, number>();
  if (kept.size === 0) return held;
  const effective = effectiveDecisions(events);
  const open = new Map<string, number>();
  for (const [index, row] of events.entries()) {
    const id = row.taskId;
    if (!id) continue;
    const line = physicalLine(events, index);
    const releaseLine = kept.get(index);
    if (row.event === "task-human") {
      open.set(id, line);
      held.delete(id);
    } else if (PLAIN_ENACTMENT.has(row.event) || row.event === "task-failed" && !stoppedBeforeDispatch(events, row, index) || row.event === TASK_REMOVED_EVENT
      || row.event === "task-approved" && effective.has(line) && approvalAction(id, row).authority !== "inert") {
      open.delete(id);
      held.delete(id);
    } else if (releaseLine !== undefined && open.get(id) === row.data.park) {
      held.set(id, releaseLine);
    }
  }
  return held;
}

/** Verify a materialized prefix by undoing its grants, then prove every successor from the audited revision. */
function replayScopeSuccessors(graph: RunGraph, events: JournalEvent[], publication: number, target: string): RunGraph | undefined {
  const effective = effectiveDecisions(events);
  const hashes = [target];
  const links: { taskId: string; amendment: z.infer<typeof ScopeAmendmentSchema> }[] = [];
  const sameFiles = (left: string[], right: string[]) => JSON.stringify(left) === JSON.stringify(right);
  for (let index = publication + 1; index < events.length; index++) {
    const row = events[index]!;
    if (row.event === "graph-rehash" || row.event === SCOPE_REVERTED || row.event === TASK_REMOVED_EVENT || row.event === SCOPE_LAPSE_EVENT) return;
    if (row.event !== "task-approved" || row.data.amendment === undefined || deferredScopeAmendment(row)) continue;
    const parsed = ScopeAmendmentSchema.safeParse(row.data.amendment);
    if (!parsed.success || !row.taskId || row.data.via !== "cli" || typeof row.data.by !== "string" || !row.data.by.trim()
      || approvalAction(row.taskId, row).authority === "inert" || !effective.has(physicalLine(events, index))
      || !hasAdjacentScopeAudit(events, row)) return;
    const audit = events[index + 1]!;
    const amendment = parsed.data;
    const originalFiles = [...new Set(amendment.beforeFiles)];
    if (audit.data.replay !== undefined || audit.data.resumeAudit !== undefined
      || recordedBinding(row.data.park)?.line !== amendment.parkLine
      || amendment.from !== hashes.at(-1) || hashes.includes(amendment.to)
      || amendment.files.length <= originalFiles.length
      || !sameFiles(amendment.files, [...new Set(amendment.files)])
      || !sameFiles(originalFiles, amendment.files.slice(0, originalFiles.length))) return;
    hashes.push(amendment.to);
    links.push({ taskId: row.taskId, amendment });
    index++;
  }
  const prefix = hashes.indexOf(graphDefinitionHash(graph));
  if (prefix < 0) return;
  let result = graph;
  const apply = ({ taskId, amendment }: typeof links[number], reverse: boolean): boolean => {
    const task = result.tasks.find((candidate) => candidate.id === taskId);
    const before = reverse ? amendment.files : amendment.beforeFiles;
    const after = reverse ? amendment.beforeFiles : amendment.files;
    if (!task || taskDefinitionFingerprint(task) !== amendment.definition || !sameFiles(task.files, before)) return false;
    result = { ...result, tasks: result.tasks.map((candidate) => candidate === task ? { ...task, files: after } : candidate) };
    return graphDefinitionHash(result) === (reverse ? amendment.from : amendment.to);
  };
  for (const link of links.slice(0, prefix).reverse()) if (!apply(link, true)) return;
  for (const link of links) if (!apply(link, false)) return;
  return result;
}

/** Row 581: classify, replay and compare in memory before the daemon can publish any rows. */
export function planResumeGraph(graph: RunGraph, journal: Pick<Journal, "dir" | "runId">, events: JournalEvent[], graphChanged: boolean): {
  graph: RunGraph; rows: JournalEvent[]; comparison: EngagementCompare;
  loadedHash: string; needsRemovalRehash: boolean; release: boolean; incorporated?: IncorporatedScope;
} {
  const refuse = (reason: string) => new Error(`refusing to resume ${journal.runId}: ${reason}`);
  const loadedIds = new Set(graph.tasks.map((t) => t.id));
  for (const id of removedTasks(events)) {
    if (loadedIds.has(id)) throw refuse(`task ${id} was removed and cannot return to the loaded graph`);
  }
  const pending = pendingRemovalTransition(events);
  if (pending?.published && events.some((row, index) => physicalLine(events, index) > pending.published!.line
    && (row.event === "graph-rehash" || row.event === SCOPE_REVERTED || row.event === TASK_REMOVED_EVENT || row.event === SCOPE_LAPSE_EVENT
      || row.event === "task-approved" && row.data.amendment !== undefined && !deferredScopeAmendment(row)))) {
    const publication = events.findIndex((_, index) => physicalLine(events, index) === pending.published!.line);
    const projected = replayScopeSuccessors(graph, events, publication, pending.target);
    const loadedHash = graphDefinitionHash(projected ?? graph);
    const comparison = engagementComparable(events, loadedHash);
    if (!projected || !comparison.comparable) {
      throw refuse(`an interrupted removal names graph ${pending.target}, but the loaded graph resolves to ${loadedHash} — restore the graph named by the removal rows or a validated scope approval revision and resume`);
    }
    return { graph: projected, rows: [], comparison, loadedHash, needsRemovalRehash: false, release: true };
  }
  const release = graphChanged || pending !== undefined;
  const definitions = release ? snapshotDefinitions(journal.dir) : new Map<string, string>();
  const removal = release ? classifyRemovals(events, definitions, loadedIds) : undefined;
  if (removal && !removal.ok) throw refuse(removal.reason);

  // Preview the tombstones first, so removed grants are already absent during scope replay. Their
  // target is the resulting graph's identity, including any retained grants the replay reapplies.
  const removals: JournalEvent[] = (removal?.rows ?? []).map(({ taskId, data }) =>
    ({ ts: "", event: TASK_REMOVED_EVENT, taskId, data }));
  const scope = planScopeAmendments(graph, [...events, ...removals], definitions, !pending?.published, release ? "recompile" : "replay");
  const loadedHash = graphDefinitionHash(scope.graph);
  if (pending && pending.target !== loadedHash) {
    throw refuse(`an interrupted removal names graph ${pending.target}, but the loaded graph resolves to ${loadedHash} — restore the graph named by the removal rows and resume`);
  }
  for (const row of removals) row.data.graph = loadedHash;
  const rows = [...removals, ...scope.rows];
  const comparison = engagementComparable([...events, ...rows], loadedHash);
  const needsRemovalRehash = (removals.length > 0 || (pending !== undefined && !pending.published))
    && !scope.rows.some((row) => row.event === "graph-rehash" && row.data.to === loadedHash);
  return { graph: scope.graph, rows, comparison, loadedHash, needsRemovalRehash, release, incorporated: scope.incorporated };
}

/**
 * The plan a resume works by, and the refusals it writes first: the decisions given for a task that is another one now
 * (`decisionsForAnotherTask`). A grant of files among them widens nothing, so the graph is planned without it.
 */
export function planResume(...[graph, journal, events, graphChanged]: Parameters<typeof planResumeGraph>): ReturnType<typeof planResumeGraph> & { refused: JournalEvent[] } {
  const grants = grantsForAnotherTask(events, graph);
  events = [...events, ...grants];
  const plan = planResumeGraph(graph, journal, events, graphChanged);
  const refused = decisionsForAnotherTask([...events, ...plan.rows], plan.graph);
  const lines = new Set(refused.flatMap((row) => row.data.lines as number[]));
  const grant = events.some((row, index) => lines.has(physicalLine(events, index)) && row.data.amendment !== undefined);
  return { ...(grant ? planResumeGraph(graph, journal, [...events, ...refused], graphChanged) : plan), refused: [...grants, ...refused] };
}

export type EngagementCompare =
  | { comparable: true; recorded: string }
  | { comparable: false; reason: "mismatch"; recorded: string }
  | { comparable: false; reason: "unbound" };

// THE shared comparator (criterion: status and resume decide through one comparator). status reads
// .comparable; resume reads .comparable plus .reason/.recorded for its refusal message and the release.
export function engagementComparable(events: JournalEvent[], loadedHash: string): EngagementCompare {
  const recorded = recordedGraphDefinitionHash(events);
  if (recorded === undefined) return { comparable: false, reason: "unbound" };
  return recorded === loadedHash ? { comparable: true, recorded } : { comparable: false, reason: "mismatch", recorded };
}

const RUN_SEQUENCE_WIDTH = 16;
const TICKET = /^\d{16}$/;

const ticketsIn = (dir: string): string[] => {
  try { return readdirSync(dir).filter((name) => TICKET.test(name)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
};
const highest = (tickets: string[]): bigint => tickets.reduce((max, name) => (BigInt(name) > max ? BigInt(name) : max), 0n);

// The daemon mints before acquiring graph.lock, and each CLI invocation has fresh module state. Claim
// a ticket with mkdir's atomic EEXIST boundary: a losing process advances and retries. Queue row 194
// (D-2102): the sequence lives at the trusted common git dir, shared by the main checkout and every
// linked worktree (a trust refusal refuses — never a per-checkout fallback), and its first ticket sits
// above this checkout's own pre-change sequence. Pruning keeps it bounded, and the durable high-water
// mark is the highest ticket itself: a prune removes a ticket only after seeing a higher one, so the
// highest ever claimed survives. A stale reader can recreate a pruned ticket, but then sees that higher
// one and claims again above it — only a ticket that is the highest after its own mkdir is issued.
function claimRunSequence(repoRoot = process.cwd()): string {
  const dir = join(trustedCommonDir(repoRoot), "tickmarkr-run-id-sequence");
  mkdirSync(dir, { recursive: true });
  const own = highest(ticketsIn(join(repoRoot, stateDirName(repoRoot), "run-id-sequence")));
  const shared = highest(ticketsIn(dir));
  let candidate = (own > shared ? own : shared) + 1n;

  while (true) {
    const suffix = candidate.toString().padStart(RUN_SEQUENCE_WIDTH, "0");
    if (suffix.length > RUN_SEQUENCE_WIDTH) throw new Error("run id sequence exhausted");
    try {
      mkdirSync(join(dir, suffix));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      candidate += 1n;
      continue;
    }
    const tickets = ticketsIn(dir);
    const top = highest(tickets);
    if (top > candidate) { candidate = top + 1n; continue; }
    for (const name of tickets) {
      if (BigInt(name) < candidate) try { rmdirSync(join(dir, name)); } catch { /* a concurrent prune took it */ }
    }
    return suffix;
  }
}

export function newRunId(now = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const instant = `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}-${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
  return `run-${instant}-${claimRunSequence()}`;
}

// Sol #4: one strict parser for every journal open/create path — generated run-… ids plus test
// suffix chars only; forbid path separators, dot-segments, and empty ids.
export function parseRunId(runId: string): string {
  const id = runId.trim();
  if (!id) throw new Error("invalid run id: empty");
  if (id.includes("/") || id.includes("\\")) throw new Error(`invalid run id: ${runId}`);
  for (const seg of id.split(/[/\\]/)) {
    if (seg === "." || seg === "..") throw new Error(`invalid run id: ${runId}`);
  }
  if (!/^run-[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) throw new Error(`invalid run id: ${runId}`);
  return id;
}

const runsDir = (repoRoot: string) => join(repoRoot, stateDirName(repoRoot), "runs");

// One JSONL reader for every append-only log: skip blanks, drop any line that
// won't parse, keeping everything before it intact.
function readJsonl(path: string): unknown[] {
  return existsSync(path) ? parseJournalText(readFileSync(path, "utf8")) : [];
}

/** The journal reader rule over bytes in hand: skip blanks, drop a torn line, keep each row's physical line. */
export function parseJournalText(raw: string): JournalEvent[] {
  const out: JournalEvent[] = [];
  for (const [sourceIndex, line] of raw.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === "object") SOURCE_LINE.set(row, sourceIndex + 1);
      out.push(row);
    } catch {
      // torn trailing write after a crash — ignore; everything before it is intact
    }
  }
  return out;
}

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";
const digestBytes = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

function optionalBytes(path: string): Buffer | undefined {
  try { return readFileSync(path); } catch (error) { if (!missing(error)) throw error; }
}

function removeFile(path: string): void {
  try { unlinkSync(path); } catch (error) { if (!missing(error)) throw error; }
}

function syncPath(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function publishMetadata(path: string, value: object): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(value));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, path);
    syncPath(dirname(path));
  } finally { removeFile(temporary); }
}

const ownerSchema = z.object({ pid: z.number().int().positive(), token: z.uuid() });
const appendPause = new Int32Array(new SharedArrayBuffer(4));

function linkOwner(path: string, temporary: string): boolean {
  try { linkSync(temporary, path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
}

function readOwner(path: string): z.infer<typeof ownerSchema> | undefined {
  const bytes = optionalBytes(path);
  return bytes === undefined ? undefined : ownerSchema.parse(JSON.parse(bytes.toString("utf8")));
}

/** Reclaimers serialize on the dead owner's unique token. A dead reclaimer leaves its
 * generation in place, so contenders can move forward without an unlink race. */
function reclaimAppendOwner(path: string, token: string, temporary: string): void {
  for (let generation = 0; ; generation++) {
    const marker = `${path}.reclaim.${token}.${generation}`;
    if (linkOwner(marker, temporary)) {
      try {
        if (readOwner(path)?.token === token) removeFile(path);
      } finally { removeFile(marker); }
      return;
    }
    const owner = readOwner(marker);
    if (!owner || isPidLive(owner.pid)) return;
  }
}

function withAppendLock<T>(journalPath: string, operation: () => T): T;
function withAppendLock<T>(journalPath: string, operation: () => T, tryOnce: boolean): T | undefined;
function withAppendLock<T>(journalPath: string, operation: () => T, tryOnce = false): T | undefined {
  const path = `${journalPath}.append.lock`;
  const owner = { pid: process.pid, token: randomUUID() };
  const temporary = `${path}.${owner.token}.tmp`;
  writeFileSync(temporary, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
  try {
    while (!linkOwner(path, temporary)) {
      if (tryOnce) return undefined;
      const current = readOwner(path);
      if (!current) continue;
      if (current.pid === process.pid) throw new Error(`recursive journal append at ${journalPath}`);
      if (!isPidLive(current.pid)) reclaimAppendOwner(path, current.token, temporary);
      Atomics.wait(appendPause, 0, 0, 5);
    }
    try { return operation(); }
    finally { removeFile(path); }
  } finally { removeFile(temporary); }
}

const splitPath = (path: string, offset: number): string => `${path}.split.${offset}`;
/** A park or failure that a resume ended without a decision (row 550): the task is pending again, as after an approval. */
export const RESUME_RELEASED_EVENT = "resume-released";

/** What the journal's rows leave each task as: running is pending again, since nothing runs in a journal. */
export function replayedStatuses(events: JournalEvent[]): Map<string, TaskStatus> {
  const { reopened } = replayStoppedFailures(events);
  const s = new Map<string, TaskStatus>();
  for (const row of reopened) s.set(row.taskId!, "pending");
  for (const e of decisionEvents(events, "status")) {
    if (!e.taskId || reopened.has(e)) continue;
    if (e.event === "task-dispatch") s.set(e.taskId, "running");
    else if (e.event === "task-done") s.set(e.taskId, "done");
    else if (e.event === "task-failed") s.set(e.taskId, "failed");
    else if (e.event === "task-human") s.set(e.taskId, "human");
    // GATE-08 (v1.12): approval is a journal EVENT, never a graph.json mutation (graph.json is compiled
    // output; recompile re-emits humanGate:true and would silently erase it — Phase 42 D-02). Events
    // replay in order, so task-human → task-approved lands on pending (last write wins). Additive-only:
    // 26 real journals with no such event replay byte-identically (D-04).
    else if (e.event === "task-approved" || e.event === RESUME_RELEASED_EVENT) s.set(e.taskId, "pending");
  }
  for (const [id, st] of s) if (st === "running") s.set(id, "pending");
  return s;
}

/** What each task came to: "spec" when only its spec calls it done. A task that an approval or a resume released, or that was started
 * again, has none yet. The last run-end speaks for a task without a closing row of its own. */
export function taskOutcomes(events: JournalEvent[]): Map<string, "done" | "spec" | "failed" | "human"> {
  const outcomes = new Map<string, "done" | "spec" | "failed" | "human">();
  const closed = new Map(events.flatMap((e) => e.taskId && ["task-done", "task-failed", "task-human"].includes(e.event) ? [[e.taskId, e]] : []));
  const endAt = events.map((e) => e.event).lastIndexOf("run-end");
  const end = events[endAt]?.data;
  const begun = new Set(events.slice(endAt + 1).flatMap((e) => e.event === "task-dispatch" ? [e.taskId] : []));
  for (const bucket of ["human", "failed", "done"] as const) {
    if (Array.isArray(end?.[bucket])) for (const id of end[bucket]) if (typeof id === "string" && !closed.has(id) && !begun.has(id)) outcomes.set(id, bucket);
  }
  for (const [id, status] of replayedStatuses(events)) {
    if (status === "done") outcomes.set(id, closed.get(id)?.data?.source === "spec" ? "spec" : "done");
    else if (status === "failed" || status === "human") outcomes.set(id, status);
  }
  return outcomes;
}
/** The kept-park row a graph-changed resume appends where it may not release (row 372, D-2186). */
export const PARK_KEPT_EVENT = "graph-change-park-kept";
const splitBookkeepingKinds = [PARK_KEPT_EVENT, REMOVAL_SPLIT_COMPLETE] as const;
const splitBookkeepingSchema = z.strictObject({
  runId: z.string(),
  line: z.number().int().positive(),
  predecessor: z.string(),
  row: z.string(),
});
const stagePath = (path: string): string => `${path}.append.stage`;
const fencePath = (path: string, offset: number): string => `${path}.fence.${offset}`;
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const stageSchema = z.strictObject({
  version: z.literal(1),
  runId: z.string(),
  offset: z.number().int().nonnegative(),
  line: z.number().int().positive(),
  predecessor: sha256Schema,
  payload: sha256Schema,
  family: z.enum(["approval", "lifecycle", "graph", "beat", "tip", "stack", "admission", "intent", "continuation"]),
  rows: z.array(z.string().min(1)).min(1).max(2),
  repeat: z.literal(true).optional(),
});
type PublicationStage = z.infer<typeof stageSchema>;

const fenceSchema = z.strictObject({
  runId: z.string(),
  line: z.number().int().positive(),
  predecessor: sha256Schema,
  fragment: sha256Schema,
  known: z.boolean(),
  observation: z.string().optional(),
});
type Fence = z.infer<typeof fenceSchema>;

function decodeMetadata<T>(schema: z.ZodType<T>, bytes?: Buffer): T | undefined {
  if (bytes === undefined) return undefined;
  try { return schema.parse(JSON.parse(bytes.toString("utf8"))); } catch { return undefined; }
}

const rowSchema = z.looseObject({
  ts: z.iso.datetime(),
  event: z.string().min(1),
  taskId: z.string().min(1).optional(),
  data: z.record(z.string(), z.unknown()),
});

const runIdAt = (path: string): string => basename(dirname(path));
const approvalCheckout = (path: string): string => join(dirname(path), "..", "..", "..");

class ApprovalPublicationPending extends Error {}

const stagedBytes = (stage: PublicationStage): Buffer => Buffer.from(stage.rows.join("\n") + "\n");
const lineAt = (prefix: Buffer): number => {
  let line = 1;
  for (const byte of prefix) if (byte === 10) line++;
  return line;
};

function stageMatches(path: string, bytes: Buffer, stage: PublicationStage): boolean {
  if (stage.runId !== runIdAt(path) || stage.offset > bytes.length || (stage.repeat && stage.family !== "continuation")) return false;
  const prefix = bytes.subarray(0, stage.offset);
  return (prefix.length === 0 || prefix.at(-1) === 10) && lineAt(prefix) === stage.line
    && digestBytes(prefix) === stage.predecessor && digestBytes(stagedBytes(stage)) === stage.payload
    && stage.rows.every((line) => !line.includes("\n") && decodeMetadata(rowSchema, Buffer.from(line)) !== undefined);
}

function splitBookkeepingProof(path: string, prefix: Buffer, fragment: Buffer) {
  const proof = decodeMetadata(splitBookkeepingSchema, optionalBytes(splitPath(path, prefix.length)));
  if (!proof || proof.runId !== runIdAt(path) || proof.line !== lineAt(prefix)
      || proof.predecessor !== digestBytes(prefix)) return;
  const staged = Buffer.from(proof.row);
  if (!staged.subarray(0, fragment.length).equals(fragment)) return;
  const row = decodeMetadata(rowSchema, staged);
  if (!row || !splitBookkeepingKinds.some((kind) => kind === row.event)) return;
  return { row, complete: staged.equals(fragment) };
}

export interface JournalSnapshot {
  raw: string;
  /** Projection input with withheld physical slots blanked. */
  classifiedRaw: string;
  events: JournalEvent[];
  sourceRows: JournalSourceRow[];
  unreadableLines: number[];
  pendingLine?: number;
}

/** A read-only snapshot. A staged pair is exposed only after its writer syncs it and retires
 * the stage. Recognized fragments occupy their original slots, including after fencing. */
function classifyJournal(path: string, bytes: Buffer, stageBytes?: Buffer, forAppend = false): JournalSnapshot {
  const raw = bytes.toString("utf8");
  const lines = raw.split("\n");
  let projected = false;
  const sourceRows: JournalSourceRow[] = [];
  const unreadableLines: number[] = [];
  const stage = decodeMetadata(stageSchema, stageBytes);
  const anchored = stage !== undefined && stageMatches(path, bytes, stage);
  const ambiguousFrom = stageBytes !== undefined && !anchored && stage && stage.offset <= bytes.length
    ? stage.offset : undefined;
  const tail = anchored ? bytes.subarray(stage.offset) : undefined;
  const knownTail = tail !== undefined && stagedBytes(stage!).subarray(0, tail.length).equals(tail);
  const metadataNames = new Set(readdirSync(dirname(path)));
  const matchingFence = (offset: number, fragment: Buffer, line: number): Fence | undefined => {
    const name = fencePath(path, offset);
    if (!metadataNames.has(basename(name))) return;
    const fence = decodeMetadata(fenceSchema, optionalBytes(name));
    if (fence?.runId === runIdAt(path) && fence.line === line
      && fence.predecessor === digestBytes(bytes.subarray(0, offset))
      && fence.fragment === digestBytes(fragment)) return fence;
  };
  let offset = 0;
  let sourceIndex = 0;
  while (offset < bytes.length) {
    const lf = bytes.indexOf(10, offset);
    const fragment = bytes.subarray(offset, lf < 0 ? bytes.length : lf);
    const line = sourceIndex + 1;
    const hide = (known: boolean) => {
      lines[sourceIndex] = "";
      projected = true;
      if (!known) unreadableLines.push(line);
    };
    const fence = matchingFence(offset, fragment, line);
    if (ambiguousFrom !== undefined && offset + fragment.length >= ambiguousFrom) {
      hide(false);
    } else if (fence) {
      hide(fence.known);
      if (fence.observation) {
        const observation = decodeMetadata(rowSchema, Buffer.from(fence.observation));
        if (observation) {
          SOURCE_LINE.set(observation, line);
          sourceRows.push({ sourceIndex, raw: observation });
          lines[sourceIndex] = fence.observation;
        }
      }
    } else if (anchored && offset >= stage.offset) {
      hide(knownTail);
      const observation = offset === stage.offset && knownTail && (tail!.length < stagedBytes(stage).length - 1
        || stage.family === "admission" && tail!.length === stagedBytes(stage).length - 1)
        ? cutObservation(stage) : undefined;
      if (observation) {
        SOURCE_LINE.set(observation, line);
        sourceRows.push({ sourceIndex, raw: observation });
        lines[sourceIndex] = JSON.stringify(observation);
      }
    } else if (lines[sourceIndex]!.trim()) {
      if (metadataNames.has(basename(splitPath(path, offset)))
          && splitBookkeepingProof(path, bytes.subarray(0, offset), fragment)?.complete) {
        hide(false);
        offset = lf < 0 ? bytes.length : lf + 1;
        sourceIndex++;
        continue;
      }
      try {
        const row: unknown = JSON.parse(lines[sourceIndex]!);
        if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("not a journal object");
        if ((lf < 0 || stageBytes && !stage) && isUnstagedPublication(row as JournalEvent)) {
          if (stageBytes) { lines[sourceIndex] = ""; projected = true; }
          throw new Error("unproved publication");
        }
        SOURCE_LINE.set(row, line);
        sourceRows.push({ sourceIndex, raw: row });
      } catch {
        unreadableLines.push(line);
      }
    }
    offset = lf < 0 ? bytes.length : lf + 1;
    sourceIndex++;
  }
  if (stageBytes && !anchored && unreadableLines.length === 0) unreadableLines.push(sourceIndex + 1);
  const observation = anchored && tail!.length === 0 ? cutObservation(stage) : undefined;
  if (observation && anchored) {
    SOURCE_LINE.set(observation, stage.line);
    sourceRows.push({ sourceIndex: stage.line - 1, raw: observation });
    lines[stage.line - 1] = JSON.stringify(observation);
    projected = true;
  }
  if (!forAppend) {
    // A result body is useful to the stack fold before its completion arrives, but a task
    // projection cannot adopt it as a verdict until the same job durably settles it.
    const completions = new Map<string, { data: Record<string, unknown>; taskId?: string }>();
    for (let index = sourceRows.length - 1; index >= 0; index--) {
      const source = sourceRows[index]!;
      const event = source.raw as JournalEvent;
      if (event.event === "stack-job-complete" && typeof event.data?.jobKey === "string") {
        completions.set(event.data.jobKey, event);
      } else if (event.event === "gate-result" && typeof event.data?.jobKey === "string"
        && typeof event.data.executionKey === "string") {
        const completion = completions.get(event.data.jobKey);
        const execution = completion?.data.execution as { executionKey?: unknown } | undefined;
        if (completion?.taskId === event.taskId && execution?.executionKey === event.data.executionKey
          && ["runId", "engagementKey", "attempt", "joinKey", "closeKey"].every((key) => completion?.data[key] === event.data[key])) continue;
        const observation = stackCutObservation(event, { publication: event.event, position: source.sourceIndex + 1 });
        SOURCE_LINE.set(observation, source.sourceIndex + 1);
        source.raw = observation;
        lines[source.sourceIndex] = JSON.stringify(observation);
        projected = true;
      }
    }
  }
  return { raw, classifiedRaw: projected ? lines.join("\n") : raw, sourceRows, unreadableLines,
    events: sourceRows.map(({ raw: row }) => row as JournalEvent), ...(anchored ? { pendingLine: stage.line } : {}) };
}

/** An append-only reader supplies its own byte cursor. Only publications with metadata
 * need the full classified fold when the cursor's bytes or stage change. */
export function journalPublicationMetadata(path: string): Buffer | undefined {
  const metadata = stagePath(path);
  return statSync(metadata, { throwIfNoEntry: false }) === undefined ? undefined : optionalBytes(metadata);
}

export function classifyJournalCursor(path: string, bytes: () => Buffer, stage: Buffer | undefined,
  unframed?: JournalEvent): JournalSnapshot | undefined {
  if (stage === undefined && !isUnstagedPublication(unframed)
    && !readdirSync(dirname(path)).some((name) => name.startsWith(`${basename(path)}.fence.`) || name.startsWith(`${basename(path)}.split.`))) return;
  return classifyJournal(path, bytes(), stage);
}

export function readJournalSnapshot(path: string, allowMissing = false): JournalSnapshot {
  for (;;) {
    const before = optionalBytes(stagePath(path));
    try {
      const start = statSync(path);
      if (!start.isFile()) throw new Error(`unreadable journal: ${path} is not a regular file`);
      // Node accepts numeric open flags here, though the readFileSync typings only list strings.
      const bytes = readFileSync(path, { flag: (constants.O_RDONLY | constants.O_NONBLOCK) as unknown as string });
      const after = optionalBytes(stagePath(path));
      const current = statSync(path);
      if (start.ino === current.ino && start.dev === current.dev && current.size >= bytes.length
        && (before === undefined ? after === undefined : after?.equals(before))) {
        const snapshot = classifyJournal(path, bytes, after);
        if (current.size === bytes.length || after !== undefined) return snapshot;
        // Growth behind a complete ordinary prefix does not invalidate that sample.
        // A stage could have appeared and retired around the read of a split pair.
        const last = snapshot.events.at(-1);
        if (bytes.at(-1) === 10 && !(last?.event === "task-approved" && last.data?.amendment !== undefined && last.data.deferred !== true)) return snapshot;
      }
    } catch (error) {
      if ((allowMissing || before !== undefined) && missing(error)) {
        if (existsSync(dirname(path))) return classifyJournal(path, Buffer.alloc(0), before);
        return { raw: "", classifiedRaw: "", sourceRows: [], unreadableLines: [], events: [] };
      }
      throw error;
    }
  }
}

// Cross-run telemetry for Phase-12 profile derivation: the last K runs' rows, each
// tagged with its runId (runIds are zero-padded run-UTCYYYYMMDD-HHMMSS-sequence ⇒ plain .sort() is
// chronological, same as latestRunId). Rows are facts, not classifications — Phase 12
// owns the quality-denominator/reward policy. A safeParse failure drops that one row
// (same posture as a torn line); a garbage row must never crash profile derivation.
// Note: a per-task row attributes to the FINAL channel — a channel escalated away from
// mid-task contributes no row; accepted for v1.6.
export function readAllTelemetry(repoRoot: string, lastK: number, opts: { after?: string } = {}): (TelemetryRow & { runId: string })[] {
  const dir = runsDir(repoRoot);
  if (!existsSync(dir)) return [];
  let runIds = readdirSync(dir).filter((d) => d.startsWith("run-")).sort();
  // VIS-03 reset cursor: UTC clock fields and a fixed-width sequence make string > chronological
  if (opts.after) runIds = runIds.filter((id) => id > opts.after!);
  runIds = runIds.slice(-lastK);
  const out: (TelemetryRow & { runId: string })[] = [];
  for (const runId of runIds) {
    for (const raw of readJsonl(join(dir, runId, "telemetry.jsonl"))) {
      const r = TelemetryRowSchema.safeParse(raw);
      if (r.success && r.data.kind !== "judge") out.push({ ...r.data, runId });
    }
  }
  return out;
}

// ponytail: fixed 50-run window; promote to a routing.learned.* config knob only if operators need to tune it.
export const RUNS_WINDOW = 50;

// OBS-543/OBS-549 use the same documented recency budget the routing profile already trusts. There is
// one directory enumeration and one journal read per selected run; both compile history and fresh-run
// feedback consume this function's folded result, so neither grows an unbounded or second reader.
export const PRIOR_JOURNAL_RUN_WINDOW = RUNS_WINDOW;

export function readPriorRunEvidence(
  repoRoot: string,
  tasks: readonly Pick<Task, "id" | "goal" | "files" | "acceptance">[],
  opts: { suppressRunId?: string } = {},
): PriorRunEvidence {
  const dir = runsDir(repoRoot);
  if (!existsSync(dir)) return { findings: [], merges: [] };
  const runIds = readdirSync(dir)
    .filter((runId) => runId.startsWith("run-") && existsSync(join(dir, runId, "journal.jsonl")))
    .sort()
    .slice(-PRIOR_JOURNAL_RUN_WINDOW);
  const folded = foldPriorEvidence(runIds.map((runId) => ({
    runId,
    events: readJournalSnapshot(join(dir, runId, "journal.jsonl"), true).events,
  })));
  const current = new Map(tasks.map((task) => [task.id, taskContentDigest(task)]));
  return {
    findings: folded.findings.filter((evidence) =>
      evidence.runId !== opts.suppressRunId
      && current.get(evidence.taskId) === evidence.taskContentDigest),
    merges: folded.merges.filter((evidence) =>
      evidence.runId !== opts.suppressRunId
      && current.get(evidence.taskId) === evidence.taskContentDigest),
  };
}

// OBS-1052(3): measured review no-verdict history, per reviewer channel, over the last ten COMPLETED
// run journals. Advisory display only — nothing here feeds discovery, routing or the review rotation
// (the run-scoped tally in run-gates is the only thing that retires a seat).
export const REVIEW_NO_VERDICT_RUN_WINDOW = 10;
export const REVIEW_NO_VERDICT_ADVISORY_AT = 2;

export interface ReviewNoVerdictHistory {
  /** completed runs measured, oldest first */
  runs: string[];
  /** window journals with a row that did not parse — their events are unknown, never zero */
  unreadable: string[];
  /** reviewer channel → review-no-verdict events; every channel seen reviewing is present, 0 included */
  counts: Map<string, number>;
}

// Unknown bytes can own a missing event and consume an unreadable history slot.
export function readJournalStrict(path: string): JournalEvent[] | undefined {
  try {
    const { events, unreadableLines } = readJournalSnapshot(path);
    if (!unreadableLines.length && events.every((row) => typeof row.event === "string")) return events;
  } catch { /* unreadable journal */ }
  return undefined;
}

export function readReviewNoVerdictHistory(repoRoot: string, window = REVIEW_NO_VERDICT_RUN_WINDOW): ReviewNoVerdictHistory {
  const history: ReviewNoVerdictHistory = { runs: [], unreadable: [], counts: new Map() };
  const dir = runsDir(repoRoot);
  if (!existsSync(dir)) return history;
  const runIds = readdirSync(dir)
    .filter((runId) => runId.startsWith("run-") && existsSync(join(dir, runId, "journal.jsonl")))
    .sort()
    .reverse();
  for (const runId of runIds) {
    // an unreadable journal holds its slot: skipping it would reach an eleventh run in its place
    if (history.runs.length + history.unreadable.length >= window) break;
    const events = readJournalStrict(join(dir, runId, "journal.jsonl"));
    if (!events) {
      history.unreadable.unshift(runId);
      continue;
    }
    if (!runHasEnded(events)) continue;
    history.runs.unshift(runId);
    for (const event of events) {
      const reviewer = event.data?.reviewer;
      if (typeof reviewer !== "string") continue;
      // Count each observation once: the terminal review gate-result repeats the last seat's
      // no-verdict note, so only the note counts and the gate row merely marks the seat as measured.
      if (event.event === "review-no-verdict") history.counts.set(reviewer, (history.counts.get(reviewer) ?? 0) + 1);
      else if (event.event === "gate-result" && event.data.gate === "review") history.counts.set(reviewer, history.counts.get(reviewer) ?? 0);
    }
  }
  return history;
}

// Row 491 (b): observed review seat time, per reviewer channel, from the same run journals and window as the
// no-verdict history above — no second state file. Display only: routing and the rotation never read it.
export const REVIEW_DURATION_SAMPLES = 20;

export interface ReviewDurationHistory {
  runs: string[];
  /** window journals with a row that did not parse — their samples are unknown, never zero */
  unreadable: string[];
  /** reviewer channel → its newest samples (oldest first) and their median */
  channels: Map<string, { medianMs: number; count: number; newest: string }>;
}

// CLOSED SAMPLE TABLE: a delivered review verdict (pass, or a parsed fail: no cause) with its seat time, or a
// review-no-verdict note whose cause is timeout. Every other cause, a seatless (no or blank reviewer), skipped,
// declined, reused or replayed row (replayedFromAttempt: a verdict copied from an earlier dispatch), a bad
// seatDurationMs, and the gate row repeating a timeout note (noVerdict, cause timeout) are not samples.
function reviewDurationSample(event: JournalEvent): { reviewer: string; ms: number } | undefined {
  const d = event.data ?? {};
  const ms = d.seatDurationMs;
  if (typeof d.reviewer !== "string" || !d.reviewer.trim() || typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return undefined;
  if (d.reused === true || d.replayedFromAttempt !== undefined || d.skipped === true || d.verdict === "skipped") return undefined;
  if (event.event === "review-no-verdict") return d.cause === "timeout" ? { reviewer: d.reviewer, ms } : undefined;
  // infra is not read: the daemon's generic classifier can stamp it on a parsed fail from its finding text
  const delivered = event.event === "gate-result" && d.gate === "review" && typeof d.pass === "boolean" && d.cause === undefined
    && d.noVerdict !== true && d.unparseable !== true;
  return delivered ? { reviewer: d.reviewer, ms } : undefined;
}

const isoTs = (ts: unknown): ts is string => typeof ts === "string" && /^\d{4}-\d{2}-\d{2}T/.test(ts) && Number.isFinite(Date.parse(ts));

export function readReviewDurationHistory(
  repoRoot: string,
  opts: { runId?: string; window?: number } = {},
): ReviewDurationHistory {
  const window = opts.window ?? REVIEW_NO_VERDICT_RUN_WINDOW;
  const history: ReviewDurationHistory = { runs: [], unreadable: [], channels: new Map() };
  const dir = runsDir(repoRoot);
  if (!existsSync(dir)) return history;
  const runIds = readdirSync(dir)
    .filter((runId) => runId.startsWith("run-") && existsSync(join(dir, runId, "journal.jsonl")))
    .sort()
    .reverse();
  // the named current run takes the first slot, whatever its id sorts as (a resumed older run included)
  const ordered = opts.runId && runIds.includes(opts.runId) ? [opts.runId, ...runIds.filter((id) => id !== opts.runId)] : runIds;
  const samples = new Map<string, { ms: number; ts: string; at: number }[]>();
  for (const runId of ordered) {
    // an unreadable journal holds its slot, exactly as in readReviewNoVerdictHistory
    if (history.runs.length + history.unreadable.length >= window) break;
    const events = readJournalStrict(join(dir, runId, "journal.jsonl"));
    const found = events?.flatMap((event) => {
      const sample = reviewDurationSample(event);
      return sample ? [{ ...sample, ts: event.ts }] : [];
    });
    // a sample whose date does not parse voids its journal too: unknown, never a wrong newest date
    if (!events || !found || found.some((s) => !isoTs(s.ts))) {
      history.unreadable.push(runId);
      continue;
    }
    if (runId !== opts.runId && !runHasEnded(events)) continue;
    history.runs.push(runId);
    for (const s of found) samples.set(s.reviewer, [...(samples.get(s.reviewer) ?? []), { ms: s.ms, ts: s.ts, at: Date.parse(s.ts) }]);
  }
  history.runs.sort();
  history.unreadable.sort();
  for (const [reviewer, all] of samples) {
    // newest by the row's own date, not the run id: a resumed run's fresh sample outranks an older run's
    const kept = [...all].sort((a, b) => a.at - b.at).slice(-REVIEW_DURATION_SAMPLES);
    const sorted = kept.map((s) => s.ms).sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    // a + (b - a) / 2: the mean of the middle two without overflowing near Number.MAX_VALUE
    const medianMs = sorted.length % 2 ? sorted[mid]! : sorted[mid - 1]! + (sorted[mid]! - sorted[mid - 1]!) / 2;
    history.channels.set(reviewer, { medianMs, count: kept.length, newest: kept[kept.length - 1]!.ts });
  }
  return history;
}

// fleet prints these rows as YAML comment lines: a line break from journal-derived text would end the comment
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");

const reviewTime = (ms: number) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m ${s % 60}s`;
};

/** doctor's "review times" rows; fleet --print prints the same rows as comment lines. */
export function reviewDurationRows(history: ReviewDurationHistory): { channel: string; verdict: "pass" | "warn"; value: string }[] {
  const unreadable = history.unreadable.length;
  const rows = [...history.channels].sort(([a], [b]) => a.localeCompare(b)).map(([channel, c]) => {
    const measured = `median ${reviewTime(c.medianMs)} over ${c.count} review${c.count === 1 ? "" : "s"} (newest ${c.newest.slice(0, 10)})`;
    return unreadable
      ? { channel, verdict: "warn" as const, value: `unknown — ${measured} in readable journals; ${unreadable} run journal${unreadable === 1 ? "" : "s"} unreadable` }
      : { channel, verdict: "pass" as const, value: measured };
  }).map((row) => ({ ...row, channel: oneLine(row.channel) }));
  if (unreadable) {
    rows.push({ channel: "unreadable", verdict: "warn", value: `unknown — ${oneLine(history.unreadable.join(", "))} did not parse; review times there are unmeasured` });
  }
  return rows;
}

/** One row per measured channel (plus one naming unreadable journals); doctor prints all, Fleet the warn rows. */
export function reviewNoVerdictRows(history: ReviewNoVerdictHistory): { channel: string; verdict: "pass" | "warn"; value: string }[] {
  const span = `the last ${history.runs.length} completed run${history.runs.length === 1 ? "" : "s"}`;
  const unreadable = history.unreadable.length;
  const rows = [...history.counts].sort(([a], [b]) => a.localeCompare(b)).map(([channel, n]) => {
    const counted = `${n} review no-verdict${n === 1 ? "" : "s"} in ${span}`;
    if (n >= REVIEW_NO_VERDICT_ADVISORY_AT) {
      return { channel, verdict: "warn" as const, value: `${counted} — advisory; review eligibility unchanged` };
    }
    return unreadable
      ? { channel, verdict: "warn" as const, value: `unknown — at least ${n} in ${span}; ${unreadable} run journal${unreadable === 1 ? "" : "s"} unreadable` }
      : { channel, verdict: "pass" as const, value: counted };
  });
  if (unreadable) {
    rows.push({ channel: "unreadable", verdict: "warn", value: `unknown — ${history.unreadable.join(", ")} did not parse; review no-verdicts there are unmeasured` });
  }
  return rows;
}

// VIS-03 reset cursor — one trimmed runId line at .tickmarkr/profile-since; absent/empty ⇒ undefined.
// Opaque: used ONLY in the runId > comparison above, never a shell or path join beyond .tickmarkr/.
export function readProfileCursor(repoRoot: string): string | undefined {
  const path = join(repoRoot, stateDirName(repoRoot), "profile-since");
  if (!existsSync(path)) return undefined;
  return readFileSync(path, "utf8").trim() || undefined;
}

// v1.46 T5 evidence hygiene state — one line per mark: `<runId> [<taskId>] <weight> # <reason>`.
// Follows the profile-since precedent: state file in .tickmarkr/, never config, never git.
const PROFILE_DISCOUNTS_RE =
  /^(run-[A-Za-z0-9][A-Za-z0-9_-]*)(?:\s+(\S+))?\s+(0|0\.5)\s+#\s+(.+)$/;

export function profileDiscountsPath(repoRoot: string): string {
  return join(repoRoot, stateDirName(repoRoot), "profile-discounts");
}

export function readProfileDiscounts(repoRoot: string): ProfileDiscount[] {
  const path = profileDiscountsPath(repoRoot);
  if (!existsSync(path)) return [];
  const out: ProfileDiscount[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const m = PROFILE_DISCOUNTS_RE.exec(trimmed);
    if (!m) continue;
    out.push({
      runId: m[1],
      ...(m[2] ? { taskId: m[2] } : {}),
      weight: m[3] === "0" ? 0 : 0.5,
      reason: m[4].trim(),
    });
  }
  return out;
}

export function appendProfileDiscount(repoRoot: string, discount: ProfileDiscount): void {
  tickmarkrDir(repoRoot);
  const line = `${discount.runId}${discount.taskId ? ` ${discount.taskId}` : ""} ${discount.weight} # ${discount.reason}\n`;
  appendFileSync(profileDiscountsPath(repoRoot), line);
}

// The one shared profile builder (criterion 4: plan and daemon share ONE code path).
// preview:true bypasses the routing.learned:off short-circuit so `tickmarkr plan` can render the
// trust-ramp preview while the daemon (no preview) stays inert (VALIDATION 13-01-11).
export function loadRoutingProfile(repoRoot: string, cfg: TickmarkrConfig, opts: { preview?: boolean } = {}): RoutingProfile | undefined {
  if (cfg.routing.learned === "off" && !opts.preview) return undefined; // never built, never passed
  const rows = readAllTelemetry(repoRoot, RUNS_WINDOW, { after: readProfileCursor(repoRoot) });
  // ROUTE-15: halfLifeRuns threads from config as a pure param; undefined ⇒ module default (byte-identical).
  const discounts = readProfileDiscounts(repoRoot);
  return rows.length ? buildProfile(rows, { halfLifeRuns: cfg.routing.learnedTuning?.halfLifeRuns, discounts }) : undefined; // cold ⇒ undefined ⇒ v1.5 dead-code path
}

const lastIndexWhere = <T>(items: readonly T[], match: (item: T) => boolean): number => {
  for (let index = items.length - 1; index >= 0; index--) if (match(items[index]!)) return index;
  return -1;
};
const lastWhere = <T>(items: readonly T[], match: (item: T) => boolean): T | undefined =>
  items[lastIndexWhere(items, match)];

function stackCutObservation(row: JournalEvent, position: Record<string, unknown>): JournalEvent {
  const keys = ["runId", "engagementKey", "attempt", "joinKey", "closeKey", "jobKey", "executionKey",
    "dispositionKey", "disposition", "approval", "S"];
  return { ts: row.ts, event: "stack-publication-incomplete", taskId: row.taskId, data: {
    ...position, ...Object.fromEntries(keys.filter((key) => key in row.data).map((key) => [key, row.data[key]])),
  } };
}

function cutObservation(stage: PublicationStage): JournalEvent | undefined {
  const row = JSON.parse(stage.rows[0]!) as JournalEvent;
  const position = { publication: row.event, position: stage.line, predecessor: stage.predecessor };
  if (stage.family === "lifecycle" && row.event === "run-start" && engagementFields(row.data)) {
    return { ts: row.ts, event: "run-start-cut", data: { ...position, supersedes: row.data.supersedes } };
  }
  if (stage.family === "tip") {
    const { tip = row.data.commandFreeTip, cmdHash, key = row.data.tipCloseKey } = row.data;
    return { ts: row.ts, event: "tip-verify-cancelled", data: { ...position, reason: "publication-cut", tip, cmdHash, key } };
  }
  if (stage.family === "stack" || stage.family === "admission") return stackCutObservation(row, position);
}

const tipPublication = new Set(["tip-verify-start", "tip-verify", "tip-verify-cached",
  "tip-verify-cancelled", "tip-verify-failed", "tip-identity-close", "run-end"]);
const tipCommands = new Set(["build", "test", "lint"]);

// Keep raw-object admission independent of the verification command runner.
function rawCommitAt(path: string, oid: string) {
  const repo = join(dirname(path), "..", "..", "..");
  const validOid = (id: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id) && id.length === oid.length;
  try {
    if (!validOid(oid) || rawGitBytes(repo, ["cat-file", "-t", oid]).toString() !== "commit\n") return;
    const bytes = rawGitBytes(repo, ["cat-file", "commit", oid]);
    const end = bytes.indexOf("\n\n");
    if (end < 0) return;
    const [first, ...headers] = bytes.subarray(0, end).toString().split("\n");
    const tree = first?.startsWith("tree ") ? first.slice(5) : "";
    const parents = headers.filter((header) => header.startsWith("parent ")).map((header) => header.slice(7));
    if (![tree, ...parents].every(validOid) || headers.slice(0, parents.length).some((header) => !header.startsWith("parent "))
      || headers.some((header) => header.startsWith("tree "))
      || rawGitBytes(repo, ["cat-file", "-t", tree]).toString() !== "tree\n") return;
    return { tree, parents };
  } catch { return undefined; }
}

function regularRefAt(path: string, branch: string, expected: string): boolean {
  const repo = join(dirname(path), "..", "..", "..");
  const ref = `refs/heads/${branch}`;
  const symbolic = gitSync(repo, ["symbolic-ref", "--quiet", ref]);
  if (symbolic.status !== 1) return false;
  const exact = gitSync(repo, ["show-ref", "--verify", "--hash", ref]);
  return exact.status === 0 && exact.stdout.trim() === expected;
}

function stackOrigin(runDir: string, recorded: unknown): string {
  if (typeof recorded !== "string" || !isAbsolute(recorded) || recorded === runDir) return runDir;
  // Keep the receipt's original paths when another process opens the same run through an alias.
  try {
    if (realpathSync.native(recorded) === realpathSync.native(runDir)) return recorded;
  } catch { /* The recorded directory cannot be verified. */ }
  return runDir;
}

function publicationFamily(path: string, prefix: JournalEvent[], rows: JournalEvent[], recovering = false): PublicationStage["family"] | undefined {
  prefix = prefix.filter((entry) => typeof entry.event === "string" && entry.data && typeof entry.data === "object");
  const row = rows[0]!;
  const { event, data, taskId } = row;
  const runId = runIdAt(path);
  if (data.runId !== undefined && data.runId !== runId) return;
  const rowLine = physicalLine(rows, 0);
  const engagementAt = lastIndexWhere(prefix, (prior) => prior.event === "run-start" || prior.event === "run-resume");
  const engagement = prefix[engagementAt];
  const current = prefix.slice(engagementAt + 1);
  const open = engagement !== undefined && !current.some((prior) => prior.event === "run-end");
  if (event === "task-approved" && (data.via === "cli" || data.via === "resume" && data.rehashLine !== undefined) && taskId) {
    if (data.via === "resume") {
      const release = pendingRemovalTransition(prefix);
      const park = recordedBinding(data.park);
      if (release?.releaseKey !== data.releaseKey || release?.published?.line !== data.rehashLine
        || data.by !== "resume --graph-changed" || !park
        || park.line >= Number(data.rehashLine)) return;
    }
    if (typeof data.by !== "string" || !data.by.trim() || approvalAction(taskId, row).authority === "inert"
      || !effectiveDecisions([...prefix, ...rows]).has(rowLine)) return;
    if (data.amendment === undefined) return rows.length === 1 ? "approval" : undefined;
    const amendment = ScopeAmendmentSchema.safeParse(data.amendment);
    if (data.deferred === true) {
      return rows.length === 1 && deferredScopeAmendment(row)?.from === recordedGraphDefinitionHash(prefix) ? "approval" : undefined;
    }
    const audit = rows[1];
    if (amendment.success && audit?.event === "graph-rehash" && audit.ts === row.ts && audit.taskId === taskId
      && audit.data.approval === row.ts && audit.data.by === data.by && audit.data.source === "approval"
      && audit.data.from === amendment.data.from && audit.data.to === amendment.data.to
      && recordedBinding(data.park)?.line === amendment.data.parkLine
      && recordedGraphDefinitionHash(prefix) === amendment.data.from
      && recordedGraphDefinitionHash([...prefix, ...rows]) === amendment.data.to) return "approval";
    return;
  }

  const lifecycle = event === "run-start" || event === "run-resume";
  if (lifecycle && data.engagementId !== undefined && !foldEngagementSpec([...prefix, row])) return;
  if (event === "run-start" && engagement === undefined && !taskId && data.integrationAnchor === "journal"
    && typeof data.baseRef === "string" && typeof data.branch === "string"
    && Number.isSafeInteger(data.pid) && Number(data.pid) > 0
    && prefix.every((prior) => ["exit-cause", "lock-reclaimed", "baseline-start", "baseline-warning", "driver-capability-absent", "watch-placement-failed",
      "herdr-app-boardless", "herdr-app-cleanup-unconfirmed",
      "rex-admitted", "rex-board-lost", "rex-receipt-lost", "rex-cleanup-unconfirmed"].includes(prior.event))) {
    try {
      const snapshot = JSON.parse(readFileSync(join(dirname(path), "graph.json"), "utf8")) as RunGraph;
      const graph = data.engagementId === undefined ? snapshot : validateGraph(snapshot);
      if (graphDefinitionHash(graph) === data.graphDefinitionHash
        && (data.engagementId === undefined || (JSON.stringify(graphSpecIdentity(graph)) === JSON.stringify({
          specPath: data.specPath, specVersion: data.specVersion,
        }) && (!recovering || regularRefAt(path, data.branch, data.baseRef))))
        && rawCommitAt(path, data.baseRef)
        && prefix.some((prior) => prior.event === "baseline-start" && prior.data.baseRef === data.baseRef)) return "lifecycle";
    } catch { /* An unproven origin cannot authorize a repair. */ }
  }
  if (event === "run-resume" && engagement && !taskId && Number.isSafeInteger(data.pid) && Number(data.pid) > 0
    && (data.integrationAnchor === "journal" || data.integrationAnchor === "legacy-ref")
    && typeof data.graphDefinitionHash === "string" && recordedGraphDefinitionHash(prefix) === data.graphDefinitionHash) {
    const start = prefix.find((prior) => prior.event === "run-start");
    const expected = lastWhere(prefix, (prior) => prior.event === "merge")?.data.commit ?? start?.data.baseRef;
    if (data.integrationAnchor === "legacy-ref" || (typeof expected === "string" && typeof start?.data.branch === "string"
      && regularRefAt(path, start.data.branch, expected))) return "lifecycle";
  }

  if (admissionAudit(row)) {
    const approval = scopeAdmissionApproval(prefix, row);
    if (!approval || !taskId || foldDecisions(prefix).pending.get(taskId)?.row !== approval
        || prefix.some((audit) => scopeAdmissionApproval(prefix, audit) === approval)) return;
  }
  if ((event === "graph-rehash" || event === SCOPE_REVERTED) && engagement && typeof data.to === "string" && /^[a-f0-9]{16}$/.test(data.to)
    && (data.source !== "approval" || data.admissionLine !== undefined || data.replay === true || data.resumeAudit === true)
    && (data.resumeAudit !== true || typeof data.auditTarget === "string" && /^[a-f0-9]{16}$/.test(data.auditTarget)
      && (data.releaseKey === undefined || data.releaseTarget === data.auditTarget
        && (data.releaseComplete !== true || data.to === data.releaseTarget)))
    && (data.from === (recordedGraphDefinitionHash(prefix) ?? null) || pendingRemovalTransition(prefix)?.target === data.to)
    && recordedGraphDefinitionHash([...prefix, row]) === data.to) return "graph";

  if (event === "daemon-beat" && open && !taskId && rows.length === 1
    && Object.keys(data).length === 2 && Number.isSafeInteger(data.pid) && Number(data.pid) > 0
    && typeof data.engagementId === "string" && data.engagementId.length > 0
    && data.engagementId === engagement.data.engagementId && data.pid === engagement.data.pid
    && !current.some((prior) => prior.event === "superseded"
      || prior.event === "exit-cause" && prior.data.cause === "deliberate")) return "beat";

  if (event === "run-beat" && open && !taskId && Number.isSafeInteger(data.pid) && Number(data.pid) > 0
    && data.pid === engagement.data.pid
    && data.predecessor === rowLine - 1 && data.engagementKey === (engagement.data.engagementKey ?? engagement.ts)
    && Number.isSafeInteger(data.progressLine) && Number(data.progressLine) > physicalLine(prefix, engagementAt)
    && current.some((prior, i) => physicalLine(prefix, engagementAt + i + 1) === data.progressLine
      && !["run-beat", "daemon-beat", "run-end"].includes(prior.event))
    && !current.some((prior) => prior.event === "run-beat" && Number(prior.data.progressLine) >= Number(data.progressLine))) return "beat";

  if (tipPublication.has(event) && open && !taskId) {
    const started = lastIndexWhere(current, (prior) => prior.event === "tip-verify-start");
    const cycle = started < 0 ? undefined : current[started];
    const after = current.slice(started + 1);
    const bound = cycle && data.tip === cycle.data.tip && data.cmdHash === cycle.data.cmdHash;
    const gates = cycle?.data.gates;
    const cancelled = after.some((prior) => prior.event === "tip-verify-cancelled");
    const closed = after.find((prior) => prior.event === "tip-identity-close");
    const red = after.some((prior) => prior.event === "tip-verify-failed");
    const green = Array.isArray(gates) && gates.length > 0 && gates.every((gate) => after.some((prior) =>
      prior.event === "tip-verify" && prior.data.gate === gate && prior.data.pass === true
        && prior.data.tip === cycle?.data.tip && prior.data.cmdHash === cycle?.data.cmdHash));
    if (event === "run-end") {
      const matched = closed !== undefined && data.tipCloseKey === closed.data.key
        && (["passed", "failed"].includes(String(closed.data.disposition))
          ? data.tipVerify === closed.data.disposition : data.tipVerify === undefined);
      const commandFree = !cycle && data.tipVerify === undefined && typeof data.commandFreeTip === "string"
        && typeof data.branch === "string" && data.branch === (engagement.data.branch ?? prefix.find((prior) => prior.event === "run-start")?.data.branch)
        && ["complete", "outstanding"].includes(String(data.approvalDisposition))
        && regularRefAt(path, data.branch, data.commandFreeTip);
      if (data.runId === runId && ["done", "failed", "human", "blocked", "pending"].every((key) => Array.isArray(data[key]))
        && (data.fatal === true || matched || commandFree || (cycle !== undefined && data.tipVerify === "failed" && red))) return "tip";
    } else if (event === "tip-verify-start" && typeof data.cmdHash === "string" && Array.isArray(data.gates)
      && (typeof data.tip === "string" || data.identityFailure === true && data.gates.length === 0)
      && data.gates.every((gate) => tipCommands.has(gate))) return "tip";
    else if (event === "tip-identity-close" && !closed && typeof data.key === "string" && typeof data.tip === "string"
      && typeof data.branch === "string" && regularRefAt(path, data.branch, data.tip)
      && (data.commandFree === true ? data.disposition === "no-commands"
        : bound && (cancelled ? data.disposition === "incomplete"
          : data.disposition === "passed" ? green && !red : data.disposition === "failed" && red))) return "tip";
    else if (cycle && !closed && !cancelled) {
      if (event === "tip-verify-cancelled") return "tip";
      if (bound && event === "tip-verify-cached" && cycle.data.cached === true
        && !after.some((prior) => prior.event === "tip-verify-cached" || prior.event === "tip-verify")) return "tip";
      if (bound && event === "tip-verify-failed" && data.gate === "integration") return "tip";
      if (bound && (event === "tip-verify" || event === "tip-verify-failed") && Array.isArray(gates)
        && gates.includes(data.gate) && !after.some((prior) => ["tip-verify", "tip-verify-failed"].includes(prior.event)
          && prior.data.gate === data.gate) && (event !== "tip-verify" || data.pass === true)) return "tip";
    }
  }

  if (event === "task-human" && taskId && typeof data.dispositionKey === "string") {
    const leave = lastWhere(prefix, (prior) => prior.event === "stack-leave" && prior.taskId === taskId);
    if (!leave || leave.data.disposition !== "park"
      || ["runId", "engagementKey", "attempt", "joinKey", "dispositionKey"].some((key) => data[key] !== leave.data[key])) return;
    const approval = recordedBinding(data.approval);
    if (data.approval !== undefined && (!approval || !effectiveDecisions(prefix).has(approval.line)
      || !prefix.some((prior, index) => prior.event === "task-approved" && prior.taskId === taskId
        && physicalLine(prefix, index) === approval.line && prior.ts === approval.ts))) return;
    return "stack";
  }

  // T9: a stack publication's original task-done is bound to its exact transaction. It continues a
  // published (not yet merged) transaction exactly once, so a cut write is rolled forward, never torn.
  if (event === "task-done" && taskId && typeof data.transactionKey === "string") {
    const published = prefix.find((prior) => prior.event === "stack-publish" && prior.taskId === taskId
      && prior.data.transactionKey === data.transactionKey);
    // It must be the exact original completion payload the intent synced, plus its binding keys.
    const intent = prefix.find((prior) => prior.event === "stack-intent" && prior.taskId === taskId
      && prior.data.transactionKey === data.transactionKey);
    const completion = intent?.data.completion;
    const expected = completion && typeof completion === "object" && !Array.isArray(completion) ? { ...(completion as Record<string, unknown>), runId, transactionKey: data.transactionKey,
      executionKey: published?.data.executionKey, E: published?.data.E, S: published?.data.S } : undefined;
    if (!published || !intent || !expected || prefix.indexOf(intent) > prefix.indexOf(published)
      || Object.keys(data).length !== Object.keys(expected).length
      || Object.entries(expected).some(([name, value]) => JSON.stringify(data[name]) !== JSON.stringify(value))
      || prefix.some((prior) => (prior.event === "task-done" || prior.event === "merge") && prior.data.transactionKey === data.transactionKey)) return;
    return "continuation";
  }
  const parsed = StackEventSchema.safeParse(row);
  if (!parsed.success || parsed.data.data.runId !== runId) return;
  const next = parsed.data;
  // T9: a stack merge naming its source E follows its transaction's bound task-done.
  if (next.event === "merge" && next.data.from !== undefined && (!prefix.some((prior) => prior.event === "task-done"
    && prior.taskId === next.taskId && prior.data.transactionKey === next.data.transactionKey)
    || prefix.some((prior) => prior.event === "merge" && prior.data.transactionKey === next.data.transactionKey))) return;
  // Claims and reservations remain unprovable when torn, even when their spelling is recognizable.
  if (next.event === "stack-reservation") return;
  if (next.event === "stack-intent" && (!open || next.data.engagementKey !== (engagement.data.engagementKey ?? engagement.ts)
    || prefix.some((prior) => prior.event === "stack-intent"
      && !prefix.some((settled) => (settled.event === "merge" && settled.data.transactionKey === prior.data.transactionKey)
        // R286: a synced keyed abandon for the same join and transaction settles the unmerged intent.
        || (settled.event === "stack-leave" && settled.data.disposition === "abandon" && settled.taskId === prior.taskId
          && settled.data.transactionKey === prior.data.transactionKey && settled.data.joinKey === prior.data.joinKey
          && settled.data.E === prior.data.E))))) return;
  if (next.event === "stack-join") {
    const dispatch = lastWhere(current, (prior) => prior.taskId === next.taskId
      && (prior.event === "task-dispatch" || prior.event === "candidate-dispatch"));
    if (!open || !dispatch || dispatch.data.attempt !== next.data.attempt
      || next.data.engagementKey !== (engagement.data.engagementKey ?? engagement.ts)) return;
  }
  // R286: a keyed abandon names its transaction; its job is the one its intent bound.
  // Any leave of a member holding an intent is folded against that intent's job, so a plain leave is refused.
  const jobKey = "jobKey" in next.data ? next.data.jobKey : next.event === "stack-leave"
    ? lastWhere(prefix, (prior) => prior.event === "stack-intent" && prior.taskId === next.taskId
      && prior.data.joinKey === next.data.joinKey
      && (next.data.transactionKey === undefined || prior.data.transactionKey === next.data.transactionKey))?.data.jobKey : undefined;
  const job = (next.event === "stack-job-start" ? next : lastWhere(prefix, (prior) => prior.event === "stack-job-start"
    && prior.taskId === next.taskId && prior.data.joinKey === next.data.joinKey && prior.data.jobKey === jobKey));
  const jobData = job?.data;
  const runDir = dirname(path);
  const result = next.event === "gate-result" ? row : job && lastWhere(prefix, (prior) =>
    prior.event === "gate-result" && prior.taskId === next.taskId
    && (["runId", "engagementKey", "attempt", "joinKey", "closeKey", "jobKey"] as const)
      .every((key) => prior.data[key] === job.data[key]));
  const originRunRoot = stackOrigin(runDir, result?.data.originRunRoot);
  const reader = createStackProofReader(join(runDir, "proof"));
  const inputs = {
    runId, originRunRoot, engineVersion: String(jobData?.engineVersion ?? ""),
    commands: (jobData?.commands ?? {}) as import("./stack.js").StackFoldInputs["commands"],
    readRawCommit: (oid: string) => rawCommitAt(path, oid),
    readCompletion: reader.read,
  };
  const integration = prefix.find((prior) => prior.event === "run-start")?.data.branch;
  if ((next.event === "stack-intent" || next.event === "stack-publish" || next.event === "merge")
    && (typeof integration !== "string" || !regularRefAt(path, integration, next.event === "stack-intent" ? next.data.E : next.data.S))) return;
  const candidate = foldStack([...prefix, row], inputs);
  const joined = candidate.active.get(next.taskId);
  const activeJoin = joined?.data.joinKey === next.data.joinKey && joined.data.attempt === next.data.attempt
    && joined.data.engagementKey === next.data.engagementKey;
  if (next.event !== "stack-publish" && next.event !== "merge" && next.event !== "stack-intent"
    && next.event !== "stack-leave" && (!open || !activeJoin
      || next.data.engagementKey !== (engagement.data.engagementKey ?? engagement.ts))) return;
  switch (next.event) {
    case "stack-intent":
      return candidate.intents.get(next.data.transactionKey)?.ts === row.ts ? "intent" : undefined;
    case "stack-publish":
      return candidate.publications.get(next.data.transactionKey)?.ts === row.ts ? "continuation" : undefined;
    case "merge":
      return candidate.merges.get(next.data.transactionKey)?.ts === row.ts ? "continuation" : undefined;
    case "stack-join":
      return !prefix.some((prior) => prior.event === "stack-join" && prior.data.joinKey === next.data.joinKey) ? "admission" : undefined;
    case "stack-leave":
      return candidate.leaves.get(next.data.dispositionKey)?.ts === row.ts
        && !prefix.some((prior) => prior.event === "stack-publication-incomplete"
          && prior.data.publication === "stack-leave" && prior.taskId === next.taskId
          && (prior.data.dispositionKey === next.data.dispositionKey || prior.data.joinKey === next.data.joinKey)
          && (prior.data.dispositionKey !== next.data.dispositionKey || prior.data.joinKey !== next.data.joinKey
            || prior.data.disposition !== next.data.disposition))
        ? "stack" : undefined;
    case "stack-close": {
      const raw = inputs.readRawCommit(next.data.S);
      if (joined?.data.joinKey === next.data.joinKey && joined.data.attempt === next.data.attempt
        && joined.data.engagementKey === next.data.engagementKey && next.data.S !== joined.data.E && next.data.S !== joined.data.H
        && raw?.tree === next.data.tree && raw.parents.join() === next.data.parents.join()
        && next.data.parents[0] === joined.data.E && next.data.parents[1] === joined.data.H
        && !prefix.some((prior) => prior.data.closeKey === next.data.closeKey)) return "admission";
      return;
    }
    default: {
      const prior = lastWhere(prefix, (entry) => entry.taskId === next.taskId &&
        (entry.event === "stack-close" || entry.event === "stack-leave" || entry.event === "stack-join"));
      if (!prior || prior.event !== "stack-close" || prior.data.closeKey !== next.data.closeKey
        || prior.data.joinKey !== next.data.joinKey || prior.data.attempt !== next.data.attempt
        || prior.data.engagementKey !== next.data.engagementKey) return;
      if (next.event === "stack-job-start") {
        const scratch = typeof prior.data.S === "string" ? inputs.readRawCommit(prior.data.S) : undefined;
        if (scratch && scratch.tree === prior.data.tree && joined && scratch.parents[0] === joined.data.E
          && scratch.parents[1] === joined.data.H && scratch.parents.length === 2
          && !prefix.some((entry) => entry.data.jobKey === next.data.jobKey)) return "admission";
        return;
      }
      const activeJob = lastWhere(prefix, (entry) => entry.taskId === next.taskId && entry.event === "stack-job-start");
      if (activeJob?.data.jobKey !== next.data.jobKey || activeJob.data.closeKey !== next.data.closeKey
        || prefix.some((entry) => entry.event === "stack-job-complete" && entry.data.jobKey === next.data.jobKey)) return;
      if (next.event === "stack-invocation") {
        const opening = next.data.opening;
        const invocations = prefix.filter((entry) => entry.event === "stack-invocation").flatMap((entry) => {
          const parsed = StackEventSchema.safeParse(entry);
          return parsed.success && parsed.data.event === "stack-invocation" ? [parsed.data] : [];
        });
        const jobInvocations = invocations.filter((entry) => entry.data.jobKey === next.data.jobKey);
        const previous = jobInvocations.at(-1)?.data.opening;
        const gates = (["build", "test", "lint"] as const).filter((gate) => inputs.commands[gate] !== undefined);
        const phases = jobInvocations.map((entry) => entry.data.opening).filter((entry) => entry.gate === opening.gate);
        if (opening.witness.rawS !== prior.data.S || opening.invocationId !== opening.nonce
          || inputs.commands[opening.gate] !== opening.configuredCommand
          || (previous?.gate !== opening.gate && gates[gates.indexOf(previous?.gate as typeof opening.gate) + 1] !== opening.gate)
          || invocations.some(({ data: { opening: old } }) => old.invocationId === opening.invocationId || old.witness.id === opening.witness.id)
          || prefix.some((entry) => entry.event === "gate-result" && entry.data.jobKey === next.data.jobKey)) return;
        if (opening.role === "scripted") {
          if (!phases.length && !opening.parentNonce && !opening.nonce.endsWith("-listing")
            && opening.actualCommand === opening.configuredCommand) return "admission";
        } else if (opening.gate === "test"
          && opening.role === ["discovery", "first-pass", "continuation-discovery", "continuation"][phases.length]) {
          if (phases.length === 0 && !opening.parentNonce && opening.nonce.endsWith("-listing")) return "admission";
          if (phases.length === 1 && !opening.parentNonce && phases[0]?.nonce === opening.nonce + "-listing") return "admission";
          if (phases.length >= 2 && opening.parentNonce === phases[1]?.nonce
            && prefix.some((entry) => entry.event === "stack-reservation" && entry.data.jobKey === next.data.jobKey)
            && (phases.length === 2 ? opening.nonce.endsWith("-listing") : phases[2]?.nonce === opening.nonce + "-listing")) return "admission";
        }
      } else if (next.event === "gate-result") {
        const { data: test } = next;
        const reservation = lastWhere(prefix, (entry) => entry.event === "stack-reservation" && entry.taskId === next.taskId
          && entry.data.jobKey === test.jobKey && entry.data.closeKey === test.closeKey && entry.data.joinKey === test.joinKey);
        if (reservation && joined && test.S === prior.data.S && test.measuredTree === prior.data.tree
          && test.E === joined.data.E && test.branch === joined.data.branch && test.commit === joined.data.subject
          && test.subjectHead === joined.data.H && test.tree === joined.data.taskTree && test.cmd === inputs.commands.test
          && test.originRunRoot === originRunRoot
          && !prefix.some((entry) => entry.data.executionKey === test.executionKey
            || entry.event === "gate-result" && entry.data.jobKey === test.jobKey)) return "stack";
      } else if (next.event === "stack-job-complete") {
        const execution = next.data.execution;
        if (execution ? candidate.executions.has(execution.executionKey)
          : ["unproved", "cancelled"].includes(next.data.outcome)) return "stack";
      }
    }
  }
}

function writeStage(path: string, prefix: Buffer, rows: string[], family: PublicationStage["family"], repeat?: true): void {
  const stage: PublicationStage = { version: 1, runId: runIdAt(path), offset: prefix.length, line: lineAt(prefix),
    predecessor: digestBytes(prefix), payload: digestBytes(Buffer.from(rows.join("\n") + "\n")), family, rows, ...(repeat ? { repeat } : {}) };
  publishMetadata(stagePath(path), stage);
}

function appendSynced(path: string, bytes: Buffer | string): void {
  appendFileSync(path, bytes);
  syncPath(path);
}

function persistFence(path: string, stage: PublicationStage, fragment: Buffer, known: boolean): void {
  const observation = cutObservation(stage);
  publishMetadata(fencePath(path, stage.offset), { runId: stage.runId, line: stage.line, predecessor: stage.predecessor,
    fragment: digestBytes(fragment), known,
    ...(observation ? { observation: JSON.stringify(observation) } : {}),
  } satisfies Fence);
}

type ValidateResumeAudit = (prefix: JournalEvent[], audit: JournalEvent) => void;

function finishPublication(path: string, frameTail: boolean, validateAudit?: ValidateResumeAudit): JournalEvent | undefined {
  let recovered: JournalEvent | undefined;
  const metadata = optionalBytes(stagePath(path));
  if (metadata !== undefined) {
    const stage = decodeMetadata(stageSchema, metadata);
    const bytes = optionalBytes(path) ?? Buffer.alloc(0);
    if (!stage || !stageMatches(path, bytes, stage)) throw new Error(`unprovable publication stage at ${path}`);
    const written = bytes.subarray(stage.offset);
    const expected = stagedBytes(stage);
    const ends = written.at(-1) === 10;
    const frozenFragment = ends ? written.subarray(0, -1) : written;
    const fence = decodeMetadata(fenceSchema, optionalBytes(fencePath(path, stage.offset)));
    const fenced = fence?.runId === stage.runId && fence.line === stage.line && fence.predecessor === stage.predecessor
      && fence.fragment === digestBytes(frozenFragment);
    if (!fenced && !expected.subarray(0, written.length).equals(written)) {
      throw new Error(`journal bytes disagree with their publication stage at ${path}:${stage.line}`);
    }
    const audit = stage.family === "graph" ? JSON.parse(stage.rows[0]!) as JournalEvent : undefined;
    if (audit?.data.resumeAudit === true && (!validateAudit || !ownsApprovalSerialization(approvalCheckout(path), stage.runId))) {
      throw new Error(`resume graph audit pending at ${path}:${stage.line} — run tickmarkr resume ${stage.runId}`);
    }
    const completeApproval = !fenced && stage.family === "approval" && written.length >= Buffer.byteLength(stage.rows[0]!);
    if (!fenced && stage.family === "approval" && !ownsApprovalSerialization(approvalCheckout(path))) {
      throw new ApprovalPublicationPending();
    }
    if (!fenced && !stage.repeat) {
      const prefix = classifyJournal(path, bytes.subarray(0, stage.offset), undefined, true);
      const rows = stage.rows.map((line, index) => withPhysicalLine(JSON.parse(line) as JournalEvent, stage.line + index));
      if (audit?.data.resumeAudit === true) {
        if (prefix.unreadableLines.length) throw new Error(`refusing to recover graph audit at ${path}: physical slot(s) ${prefix.unreadableLines.join(", ")} (unverified). Stop writers and restore verified journal bytes, then run \`tickmarkr resume ${stage.runId}\`.`);
        validateAudit!(prefix.events, rows[0]!);
      }
      if (publicationFamily(path, prefix.events, rows, true) !== stage.family) {
        throw new Error(`journal cannot revalidate the staged publication at ${path}:${stage.line}`);
      }
    }
    // An incomplete scope admission has no durable decision yet. The daemon
    // must recheck the route or battery before publishing it on resume.
    if (!fenced && (written.equals(expected)
      || stage.family === "graph" && (!audit || !admissionAudit(audit)) || stage.repeat
      || completeApproval
      || (stage.rows.length === 1 && written.length === expected.length - 1
        && (!["lifecycle", "beat", "admission"].includes(stage.family)
          || stage.family === "lifecycle" && engagementFields(JSON.parse(stage.rows[0]!).data) !== undefined
          || stage.family === "beat" && JSON.parse(stage.rows[0]!).event === "daemon-beat")))) {
      if (written.length < expected.length) appendSynced(path, expected.subarray(written.length));
      else syncPath(path);
      recovered = JSON.parse(stage.rows[0]!) as JournalEvent;
    } else {
      if (!fenced) persistFence(path, stage, frozenFragment, true);
      if (!fenced || !ends) appendSynced(path, "\n");
      else syncPath(path);
      if (stage.family === "continuation") {
        const framed = readFileSync(path);
        writeStage(path, framed, stage.rows, stage.family, true);
        appendSynced(path, expected);
        recovered = JSON.parse(stage.rows[0]!) as JournalEvent;
      }
    }
    removeFile(stagePath(path));
    syncPath(dirname(path));
  }

  if (!frameTail) return recovered;
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch (error) { if (missing(error)) return recovered; throw error; }
  let needsFrame = false;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`unwritable journal: ${path} is not a regular file`);
    if (stat.size) {
      const tail = Buffer.alloc(1);
      needsFrame = readSync(fd, tail, 0, 1, stat.size - 1) === 1 && tail[0] !== 10;
    }
  } finally { closeSync(fd); }
  if (needsFrame) {
    const bytes = readFileSync(path);
    const offset = bytes.lastIndexOf(10) + 1;
    const fragment = bytes.subarray(offset);
    if (isUnstagedPublication(parseJournalText(fragment.toString("utf8"))[0])) {
      publishMetadata(fencePath(path, offset), { runId: runIdAt(path), line: lineAt(bytes.subarray(0, offset)),
        predecessor: digestBytes(bytes.subarray(0, offset)), fragment: digestBytes(fragment), known: false } satisfies Fence);
    }
    appendSynced(path, "\n");
  }
  return recovered;
}

function isUnstagedPublication(row?: JournalEvent): boolean {
  if (!row || typeof row.event !== "string" || !row.data) return false;
  return row.event.startsWith("stack-") || row.data.executionKey !== undefined || row.data.dispositionKey !== undefined
    || row.event === "test-interrupted-recheck-claimed" || row.event === "test-interrupted-retry-reserved"
    || row.event === "run-beat" || row.event === "daemon-beat" || (row.event === "task-approved" && (row.data.via === "cli" || row.data.rehashLine !== undefined))
    || (row.event === "run-start" && row.data.integrationAnchor === "journal")
    || (row.event === "run-resume" && row.data.integrationAnchor !== undefined)
    || (row.event === "run-end" && row.data.runId !== undefined) || row.event === "graph-rehash" || row.event === SCOPE_REVERTED
    || tipPublication.has(row.event) && row.event !== "run-end";
}

function mayStage(row: JournalEvent): boolean {
  return row.event === "task-approved" && (row.data.via === "cli" || row.data.rehashLine !== undefined) || tipPublication.has(row.event)
    || ["run-start", "run-resume", "run-beat", "daemon-beat", "graph-rehash", SCOPE_REVERTED].includes(row.event)
    || row.event.startsWith("stack-") || row.data.executionKey !== undefined || row.data.dispositionKey !== undefined;
}

const hasJournal = (dir: string): boolean => {
  const path = join(dir, "journal.jsonl");
  return existsSync(path) || existsSync(stagePath(path));
};

/** Status may examine many older runs. Usually the first few lines already
 * rule out a successor. Only a complete start can do that. Uncertain reads
 * and possible matches still go through the full publication validator. */
function maySupersede(path: string, predecessor: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    // An unrelated directory or pipe cannot carry a published successor start.
    if (!stat.isFile()) return false;
    const prefix = Buffer.allocUnsafe(Math.min(64 * 1024, stat.size));
    const bytes = prefix.subarray(0, readSync(fd, prefix));
    const complete = bytes.lastIndexOf(10);
    if (complete < 0) return true;
    for (const raw of bytes.toString("utf8", 0, complete).split("\n")) {
      if (!raw.includes("run-start")) continue;
      let row: JournalEvent;
      try { row = JSON.parse(raw); } catch { return true; }
      if (row?.event === "run-start") return row.data?.supersedes === predecessor;
    }
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

export class Journal {
  private constructor(
    public readonly dir: string,
    public readonly runId: string,
    private readonly narrate?: (event: JournalEvent) => void,
  ) {}

  static create(repoRoot: string, runId: string, narrate?: (event: JournalEvent) => void): Journal {
    const id = parseRunId(runId);
    const dir = join(runsDir(repoRoot), id);
    if (hasJournal(dir)) throw new Error(`journal already exists for ${id}`);
    mkdirSync(dir, { recursive: true });
    return new Journal(dir, id, narrate);
  }

  static open(repoRoot: string, runId: string, narrate?: (event: JournalEvent) => void): Journal {
    const id = parseRunId(runId);
    const dir = join(runsDir(repoRoot), id);
    if (!hasJournal(dir)) throw new Error(`no journal for ${id} at ${dir}`);
    return new Journal(dir, id, narrate);
  }

  static openForResume(repoRoot: string, id: string, narrate?: (event: JournalEvent) => void): Journal {
    id = parseRunId(id);
    const journal = new Journal(join(runsDir(repoRoot), id), id, narrate);
    if (!hasJournal(journal.dir)) throw journal.initialStartRefusal();
    return journal;
  }

  initialStartRefusal(cause?: unknown): Error {
    const snapshot = readJournalSnapshot(this.journalPath, true);
    const cut = snapshot.events.find((row) => row.event === "run-start-cut");
    const position = cut?.data.position ?? snapshot.pendingLine ?? snapshot.unreadableLines[0];
    const slot = typeof position === "number" ? ` at physical slot ${position}` : "";
    let predecessor = "";
    if (cause === undefined && typeof cut?.data.supersedes === "string") {
      try { predecessor = ` To continue the predecessor, run \`tickmarkr resume ${parseRunId(cut.data.supersedes)}\`.`; }
      catch { /* A malformed predecessor cannot name a recovery command. */ }
    }
    const missing = existsSync(this.journalPath) ? "has no run-start event that can admit work"
      : `has no journal for ${this.runId}`;
    return new Error(`refusing to resume ${this.runId}: ${this.journalPath}${slot} ${missing}. `
      + "Repeat the original `tickmarkr run` invocation with its original options at concurrency one (`--concurrency 1`) to create a fresh run ID."
      + predecessor, { cause });
  }

  // withJournal: journal.jsonl appears at first append, after Journal.create mkdirs — a caller that
  // will Journal.open the result (status, report) must fall back to the newest run that is actually
  // readable, not throw on the mkdir-to-first-append window. Raw default stays for telemetry-scoped
  // callers (profile cursor), where a journal-less run dir still counts.
  static latestRunId(repoRoot: string, opts: { withJournal?: boolean } = {}): string | null {
    if (!existsSync(runsDir(repoRoot))) return null;
    const ids = readdirSync(runsDir(repoRoot))
      .filter((d) => d.startsWith("run-") && (!opts.withJournal || hasJournal(join(runsDir(repoRoot), d))))
      .sort();
    return ids.at(-1) ?? null;
  }

  private get journalPath() {
    return join(this.dir, "journal.jsonl");
  }

  /** Validate the original start without depending on the current value of its integration ref. */
  supersessionStart(predecessorId?: string): JournalEvent | undefined {
    const path = this.journalPath;
    const bytes = optionalBytes(path);
    if (!bytes?.includes('"supersedes"')) return;
    const stageBytes = optionalBytes(stagePath(path));
    const snapshot = classifyJournal(path, bytes, stageBytes, true);
    const at = snapshot.events.findIndex((row) => row.event === "run-start");
    let start: JournalEvent | undefined = snapshot.events[at];
    let prefix = snapshot.events.slice(0, at);
    const stage = decodeMetadata(stageSchema, stageBytes);
    if (!start && stage?.family === "lifecycle" && stage.rows.length === 1
        && stageMatches(path, bytes, stage) && bytes.subarray(stage.offset).equals(stagedBytes(stage))) {
      if (optionalBytes(fencePath(path, stage.offset))) return;
      start = JSON.parse(stage.rows[0]!) as JournalEvent;
      prefix = snapshot.events;
    }
    if (start?.event !== "run-start" || !start.data || !engagementFields(start.data)
        || !rowSchema.shape.ts.safeParse(start.ts).success
        || typeof start.data.supersedes !== "string" || start.data.supersedes === this.runId
        || predecessorId !== undefined && start.data.supersedes !== predecessorId
        || typeof start.data.branch !== "string" || !start.data.branch.endsWith(this.runId)) return;
    try { if (parseRunId(start.data.supersedes) !== start.data.supersedes) return; }
    catch { return; }
    // A stage can remain after the journal sync. A reader of a complete matching staged start
    // establishes durability itself before treating it as authority. No successor append lock is taken.
    const policy = start.data.effectivePolicy as { config?: { integrationBranchPrefix?: unknown } } | undefined;
    const branchPrefix = policy?.config?.integrationBranchPrefix;
    if (typeof branchPrefix === "string" && start.data.branch !== branchPrefix + this.runId) return;
    const startLine = at === -1 ? stage!.line : physicalLine(snapshot.events, at);
    if (snapshot.unreadableLines.some((line) => line <= startLine)
        || publicationFamily(path, prefix, [start]) !== "lifecycle") return;
    if (at === -1) syncPath(path);
    return start;
  }

  /** A durable successor may be the only record after a crash before the reverse append.
   * A polling reader may memoize negative observations, never a positive decision or a write.
   * A reader may also skip a sibling it cannot read. Resume must not: that sibling may be the successor. */
  successorFromStarts(misses?: Map<string, string>, skipUnreadable = false): { runId: string; start: JournalEvent } | undefined {
    const runs = dirname(this.dir);
    const entries = readdirSync(runs, { withFileTypes: true });
    let successor: { runId: string; start: JournalEvent } | undefined;
    for (const entry of entries.sort((a, b) => b.name.localeCompare(a.name))) {
      const { name } = entry;
      if (!entry.isDirectory()
          || name === this.runId || !/^run-[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) continue;
      const next = new Journal(join(runs, name), name);
      try {
        let stamp: string | undefined;
        if (misses) {
          const path = next.journalPath;
          const parts = [path, stagePath(path), join(next.dir, "graph.json"), next.dir];
          stamp = parts.map(part => {
            const st = lstatSync(part, { bigint: true, throwIfNoEntry: false });
            return st ? [st.dev, st.ino, st.size, st.ctimeNs].join("/") : "-";
          }).join(":");
          if (misses.get(name) === stamp) continue;
        }
        const start = maySupersede(next.journalPath, this.runId) ? next.supersessionStart(this.runId) : undefined;
        if (!start && stamp) misses?.set(name, stamp);
        if (start && (!successor || start.ts > successor.start.ts)) {
          successor = { runId: name, start };
        }
      } catch (error) { if (!skipUnreadable) throw error; }
    }
    return successor;
  }

  successor(): { runId: string; start?: JournalEvent } | undefined {
    const successor = this.successorFromStarts();
    if (successor) return successor;
    const path = this.journalPath;
    const bytes = optionalBytes(path);
    if (!bytes) return;
    // Legacy authority requires a complete physical row too.
    const complete = bytes.subarray(0, bytes.lastIndexOf(10) + 1);
    const reverse = classifyJournal(path, complete, optionalBytes(stagePath(path))).events
      .reverse().find((row) => row.event === "superseded" && typeof row.data?.by === "string");
    if (reverse) return { runId: reverse.data.by as string };
  }

  assertApprovalAllowed(): void {
    const successor = this.successor();
    if (successor) throw new Error(`refusing to approve in ${this.runId}: superseded by ${successor.runId}`);
  }

  /** Sample after the successor has released its own append boundary. */
  supersessionReport(successorId: string, repairReverse = false): { decisions: string; repair?: string } {
    return withAppendLock(this.journalPath, () => {
      const bytes = readFileSync(this.journalPath);
      const stage = optionalBytes(stagePath(this.journalPath));
      const snapshot = classifyJournal(this.journalPath, bytes, stage);
      const staged = decodeMetadata(stageSchema, stage);
      if (staged?.family === "approval" && stageMatches(this.journalPath, bytes, staged)
          && bytes.subarray(staged.offset).equals(stagedBytes(staged))
          && !optionalBytes(fencePath(this.journalPath, staged.offset))) {
        const rows = staged.rows.map((line, index) =>
          withPhysicalLine(JSON.parse(line) as JournalEvent, staged.line + index));
        if (publicationFamily(this.journalPath, snapshot.events, rows) === "approval") {
          syncPath(this.journalPath);
          snapshot.events.push(...rows);
        }
      }
      const approvals = new Map(snapshot.events.map((row, index) => [physicalLine(snapshot.events, index), row]));
      const decisionsView = snapshot.events.filter((row, index) => {
        if (row.event !== "task-approved" || row.data?.via !== "cli" || row.data.amendment === undefined) return true;
        if (deferredScopeAmendment(row)) return true;
        const audit = approvals.get(physicalLine(snapshot.events, index) + 1);
        return audit?.event === "graph-rehash" && audit.taskId === row.taskId && audit.data?.approval === row.ts;
      });
      const { open } = foldDecisions(decisionsView);
      const decisions = open.flatMap(({ taskId, line, stale }) => {
        const row = approvals.get(line)!;
        return stale === undefined && approvalAction(taskId, row).authority !== "inert"
          ? [`${taskId} ${String(row.data.release ?? "approve")} (journal line ${line})`] : [];
      });
      const report = decisions.length ? `; accepted but unenacted decisions: ${decisions.join(", ")}` : "";
      return { decisions: report, ...(repairReverse ? { repair: this.repairReverseLocked(successorId, bytes, stage) } : {}) };
    });
  }

  repairSupersessionReverse(successorId: string): string | undefined {
    return withAppendLock(this.journalPath, () => this.repairReverseLocked(successorId,
      readFileSync(this.journalPath), optionalBytes(stagePath(this.journalPath))));
  }

  private repairReverseLocked(successorId: string, bytes: Buffer, stage?: Buffer): string | undefined {
    const offset = bytes.lastIndexOf(10) + 1;
    const prefix = bytes.subarray(0, offset);
    const complete = classifyJournal(this.journalPath, prefix, stage);
    const matches = (row?: JournalEvent) => row?.event === "superseded" && row.data?.by === successorId;
    const line = complete.events.findIndex(matches);
    const reverseSlot = line === -1 ? undefined : physicalLine(complete.events, line);
    const invalidRow = complete.events.findIndex((row) => typeof row.event !== "string" || !row.data || typeof row.data !== "object");
    const damaged = Math.min(complete.unreadableLines[0] ?? Infinity,
      invalidRow === -1 ? Infinity : physicalLine(complete.events, invalidRow));
    const earlierCut = Number.isFinite(damaged) && (reverseSlot === undefined || damaged < reverseSlot) ? damaged : undefined;
    if (reverseSlot !== undefined && earlierCut === undefined) return;

    const fragment = bytes.subarray(offset).toString("utf8");
    const matched = matches(decodeMetadata(rowSchema, bytes.subarray(offset)));
    const timestamp = /^\{"ts":"([^"]+)"/.exec(fragment)?.[1];
    const canonical = JSON.stringify({ ts: timestamp ?? new Date().toISOString(), event: "superseded", data: { by: successorId } });
    const attribution = canonical.slice(0, -2);
    const slot = earlierCut ?? complete.pendingLine;
    if (slot !== undefined || stage || fragment && !matched &&
        !(rowSchema.shape.ts.safeParse(timestamp).success && fragment.startsWith(attribution) && canonical.startsWith(fragment))) {
      return `Predecessor journal ${this.journalPath}, physical slot ${slot ?? lineAt(prefix)}. `
        + `Stop writers, restore verified journal bytes preserving complete rows and positions, then retry \`tickmarkr resume ${this.runId}\`.`;
    }
    appendSynced(this.journalPath, (matched ? "" : canonical.slice(fragment.length)) + "\n");
  }

  // The object overload is the T32 write boundary: all new decision writes validate as one closed
  // union member before persistence. The tuple overload is retained solely for the current producer
  // corpus; T38/T40 own migrating those call sites, so this task neither dual-writes nor changes their
  // emitted bytes.
  append(decision: DecisionEventWrite): void;
  append(event: string, taskId?: string, data?: Record<string, unknown>, requiresApproval?: boolean): void;
  append(
    eventOrDecision: string | DecisionEventWrite,
    taskId?: string,
    data: Record<string, unknown> = {},
    requiresApproval = false,
  ): void {
    this.appendEvent(eventOrDecision, taskId, data, requiresApproval);
  }

  /** The sample is opaque to the scheduler. Its timestamp is never compared with a clock. */
  progressSample(): string | undefined {
    try {
      const stat = lstatSync(this.journalPath, { bigint: true });
      if (stat.isFile()) return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
    } catch { /* An unavailable sample cannot admit a beat. */ }
  }

  tryDaemonBeat(engagementId: string, expectedProgress: string): void {
    this.appendEvent("daemon-beat", undefined, { pid: process.pid, engagementId }, false, expectedProgress);
  }

  private appendEvent(
    eventOrDecision: string | DecisionEventWrite,
    taskId: string | undefined,
    data: Record<string, unknown>,
    requiresApproval: boolean,
    expectedProgress?: string,
  ): void {
    const tryBeat = expectedProgress !== undefined;
    const appendLocked = () => withAppendLock(this.journalPath, () => {
      if ((requiresApproval || data.resumeAudit === true) && !ownsApprovalSerialization(approvalCheckout(this.journalPath), this.runId)) {
        throw new Error(`approval serialization lost for ${this.runId}`);
      }
      if (tryBeat && (this.progressSample() !== expectedProgress || this.hasPendingPublication())) return;
      const recovered = tryBeat ? undefined : finishPublication(this.journalPath, true);
      const decisionRow: DecisionEvent | undefined = typeof eventOrDecision === "string"
        ? undefined
        : DecisionEventSchema.parse({ ...eventOrDecision, ts: new Date().toISOString() });
      const event = decisionRow?.event ?? eventOrDecision as string;
      const rowTaskId = decisionRow && "taskId" in decisionRow ? decisionRow.taskId : taskId;
      const inputData: Record<string, unknown> = decisionRow?.data ?? data;
      // A retry of the same fatal close or ref continuation may have just completed its first write.
      if (recovered?.event === event && recovered.taskId === rowTaskId
        && ((event === "run-end" && inputData.fatal === true && recovered.data.fatal === true
          && recovered.data.error === JSON.parse(redactSecrets(JSON.stringify(inputData.error ?? ""))))
          || (inputData.transactionKey !== undefined && inputData.transactionKey === recovered.data.transactionKey))) {
        return { lines: [], event, evidence: undefined };
      }
      // OBS-738: terminal and resume records reduce the journal that precedes them. Neither re-derives
      // recovery facts from task-human prose: preserved refs come from preservedRefsByTask, and the
      // upheld brief comes from the established prompt/replay reducer.
      const priorEvents = event === "run-end" || event === "resume-restore" ? this.read() : [];
      const reducedData = event === "run-end"
        ? (() => {
            const preservedRefs = [...preservedRefsByTask(priorEvents)].flatMap(([preservedTaskId, refs]) =>
              refs.map(({ ref, diffCommand }) => ({ taskId: preservedTaskId, ref, diffCommand })));
            const reduced = preservedRefs.length > 0 ? { ...inputData, preservedRefs } : inputData;
            // C1: the terminal record carries the owed-check fold as of this append, revalidated from
            // each discharge's artifact — a reopened journal re-reduces, it never copies a prior total.
            // Canonical (validated) rows are strict and keep their schema; the live producer is the tuple.
            // A fatal record folds over itself, so its own owedChecks already read unknown with the crash.
            const folded = !decisionRow && data.fatal === true ? [...priorEvents, { ts: new Date().toISOString(), event, data }] : priorEvents;
            return decisionRow ? reduced : { ...reduced, owedChecks: foldOwedChecks(folded, join(this.dir, "..", "..", "..")) };
          })()
        : event === "resume-restore" && rowTaskId && restoresUpheldFeedback(effectiveEvents(priorEvents), rowTaskId)
          ? {
              ...inputData,
              upheldFeedbackRestoredFor: rowTaskId,
              summary: `upheld feedback restored for ${rowTaskId}`,
            }
          : inputData;
      const evidence = judgePersistence.getStore();
      const failed = evidence?.invocations.filter((invocation) => invocation.transcript !== undefined) ?? [];
      let persistedData: Record<string, unknown> = event === "judge-retry" && failed.length > 0
        ? {
            ...reducedData,
            transcript: failed[0]!.transcript,
            ...(failed[1] ? { retryTranscript: failed[1].transcript } : {}),
          }
        : reducedData;
      // Queue row 626 R1–R4: persist only the eligible comparison record. The observed
      // judgment remains available to the daemon through its in-round gate result.
      if (event === "gate-result" && persistedData.gate === "acceptance" && "judgment" in persistedData) {
        const judgment = durableJudgment(persistedData);
        persistedData = { ...persistedData };
        if (judgment) persistedData.judgment = judgment;
        else delete persistedData.judgment;
      }
      const row: JournalEvent = decisionRow
        ? { ...decisionRow, data: persistedData }
        : { ts: new Date().toISOString(), event, ...(taskId ? { taskId } : {}), data: persistedData };
      // T3 secret redaction: only the persisted bytes are masked — the caller's data stays untouched in
      // memory. The narrator receives the persisted (masked) row so a pane sink never shows a credential.
      const rows = [row];
      if (event === "task-approved" && row.data.amendment !== undefined && row.data.deferred !== true) {
        const amendment = ScopeAmendmentSchema.parse(row.data.amendment);
        // Publish permission and its graph audit in one append. Otherwise a live sweep can read
        // permission between the two writes, race the CLI's rehash, and audit the revision twice.
        rows.push({ ts: row.ts, event: "graph-rehash", taskId: row.taskId, data: {
          from: amendment.from, to: amendment.to, approval: row.ts, by: row.data.by, source: "approval",
        } });
      }
      const lines = rows.map((entry) => redactSecrets(JSON.stringify(entry)));
      let staged = false;
      if (mayStage(row)) {
        const prefix = optionalBytes(this.journalPath) ?? Buffer.alloc(0);
        const nextLine = lineAt(prefix);
        const emitted = lines.map((line, index) => withPhysicalLine(JSON.parse(line) as JournalEvent, nextLine + index));
        const before = classifyJournal(this.journalPath, prefix, undefined, true);
        // The timer leaves repair to ordinary writers. Recheck after inspecting the tail under
        // the append lock, so even a writer admitted just ahead of the timer resets silence.
        if (tryBeat && (prefix.at(-1) !== 10 || before.unreadableLines.length > 0
          || this.progressSample() !== expectedProgress)) return;
        if (row.data.resumeAudit === true || row.data.rehashLine !== undefined && event === "task-approved") {
          this.assertReadableSplit(before);
        }
        const prior = before.events;
        if (requiresApproval && foldDecisions(prior).open.some((decision) => decision.taskId === taskId && decision.stale === undefined)) {
          throw new Error(`an approval for ${taskId} was already published in ${this.runId}`);
        }
        const requireCreatedAnchor = event === "run-start" && row.data.supersedes !== undefined && row.data.engagementId !== undefined;
        const family = publicationFamily(this.journalPath, prior, emitted, requireCreatedAnchor);
        if (family !== undefined && (family !== "beat" || row.data.pid === process.pid)) {
          if (prefix.length > 0) syncPath(this.journalPath);
          if (family === "lifecycle" && event === "run-start" && row.data.engagementId !== undefined) {
            syncPath(join(this.dir, "graph.json"));
          }
          if (family === "approval" && row.data.via === "cli" && requiresApproval) this.assertApprovalAllowed();
          writeStage(this.journalPath, prefix, lines, family);
          staged = true;
        } else if (tryBeat) return;
        else if (row.data.engagementId !== undefined && (event === "run-start" || event === "run-resume")
          || row.data.resumeAudit === true || admissionAudit(row) || row.data.source === "scope-refusal" && row.event === "graph-rehash" || requiresApproval || (row.event === "task-approved" && row.data.via === "cli" && ownsApprovalSerialization(approvalCheckout(this.journalPath), this.runId))
          || ["stack-intent", "stack-publish", "stack-join", "stack-close", "stack-job-start", "stack-invocation",
            "stack-job-complete", "stack-leave", "tip-identity-close", "run-beat", "daemon-beat"].includes(row.event)
          || (row.event === "merge" && row.data.transactionKey !== undefined)
          || (row.event === "task-done" && row.data.transactionKey !== undefined)
          || (row.event === "task-human" && row.data.dispositionKey !== undefined)
          || (row.event === "gate-result" && row.data.executionKey !== undefined)) {
          throw new Error(`${row.event} lost its journal binding at ${this.journalPath}`);
        }
      }
      const payload = lines.join("\n") + "\n";
      if (event === "graph-change-park-kept" || event === REMOVAL_SPLIT_COMPLETE) {
        if (requiresApproval) {
          const prefix = optionalBytes(this.journalPath) ?? Buffer.alloc(0);
          const snapshot = classifyJournal(this.journalPath, prefix);
          this.assertReadableSplit(snapshot);
          const split = pendingRemovalTransition(snapshot.events);
          if (!split?.published || split.published.line !== row.data.rehashLine || split.releaseKey !== row.data.releaseKey) {
            throw new Error(`split bookkeeping lost its journal binding at ${this.journalPath}`);
          }
          const proof = splitPath(this.journalPath, prefix.length);
          if (prefix.length > 0) syncPath(this.journalPath);
          publishMetadata(proof, { runId: this.runId, line: lineAt(prefix),
            predecessor: digestBytes(prefix), row: lines[0]! });
          appendSynced(this.journalPath, payload);
          removeFile(proof);
          syncPath(this.dir);
          return { lines, event, evidence };
        }
      }
      if (staged || ["stack-reservation", "test-interrupted-retry-reserved", "test-interrupted-recheck-claimed"].includes(event)) {
        appendSynced(this.journalPath, payload);
      } else {
        appendFileSync(this.journalPath, payload);
      }
      if (staged) {
        removeFile(stagePath(this.journalPath));
        syncPath(this.dir);
      }
      return { lines, event, evidence };
    }, tryBeat);
    const result = (() => {
      let recoverApproval = false;
      for (;;) {
        try { return recoverApproval ? withApprovalRecoveryLock(approvalCheckout(this.journalPath), this.runId, appendLocked) : appendLocked(); }
        catch (error) {
          if (!(error instanceof ApprovalPublicationPending)) throw error;
          recoverApproval = true;
        }
      }
    })();
    if (!result) return;
    const { lines, event, evidence } = result;
    if (event === "daemon-beat") return;
    for (const line of lines) {
      try {
        this.narrate?.(JSON.parse(line) as JournalEvent);
      } catch {
        // narration is observational; a broken sink must not affect the journal or run
      }
    }
    if (evidence && !evidence.written && (event === "judge-retry" || event === "gate-result")) {
      evidence.written = true;
      for (const invocation of evidence.invocations) {
        const colon = invocation.channel.indexOf(":");
        const adapter = colon === -1 ? invocation.channel : invocation.channel.slice(0, colon);
        const model = colon === -1 ? "" : invocation.channel.slice(colon + 1);
        this.telemetry({
          kind: "judge",
          taskId: invocation.taskId,
          shape: "judge",
          adapter,
          model,
          channel: invocation.channel,
          attempts: 1,
          outcome: invocation.outcome,
          durationMs: invocation.durationMs,
          judgeOutcome: invocation.judgeOutcome,
        });
      }
    }
  }

  appendApproval(taskId: string, data: Record<string, unknown>): void {
    this.append("task-approved", taskId, data, true);
  }

  appendSplitBookkeeping(event: typeof splitBookkeepingKinds[number], taskId: string | undefined,
    data: Record<string, unknown>): void {
    this.append(event, taskId, data, true);
  }

  assertReadableSplit(snapshot = readJournalSnapshot(this.journalPath)): JournalEvent[] {
    const malformed = snapshot.events.flatMap((row, index) => typeof row.event !== "string"
      || !row.data || typeof row.data !== "object"
      || row.event === "stack-reservation" && !StackEventSchema.safeParse(row).success
      || ["test-interrupted-retry-reserved", "test-interrupted-recheck-claimed"].includes(row.event)
        && (typeof row.taskId !== "string" || !row.taskId || typeof row.data.commit !== "string" || !row.data.commit
          || row.event === "test-interrupted-retry-reserved" && (!Number.isSafeInteger(row.data.attempt) || Number(row.data.attempt) < 0)) ? [physicalLine(snapshot.events, index)] : []);
    if (snapshot.unreadableLines.length === 0 && malformed.length === 0) return snapshot.events;
    const bytes = Buffer.from(snapshot.raw);
    const unreadable = new Set([...snapshot.unreadableLines, ...malformed]);
    const slots: string[] = [];
    let offset = 0;
    for (const [index, line] of snapshot.raw.split("\n").entries()) {
      const physical = index + 1;
      if (unreadable.has(physical)) {
        const prefix = bytes.subarray(0, offset);
        const proof = splitBookkeepingProof(this.journalPath, prefix, Buffer.from(line));
        const event = proof?.row.event;
        const release = pendingRemovalTransition(snapshot.events.filter((entry, at) => physicalLine(snapshot.events, at) < physical));
        const verified = proof && !proof.complete && line.includes(`"event":"${event}"`)
          && release?.published?.line === proof.row.data.rehashLine && release?.releaseKey === proof.row.data.releaseKey;
        slots.push(verified
          ? `physical slot ${physical} (${event}). Stop writers, back up the journal, and blank only this slot with whitespace preserving subsequent offsets. Delimit an unterminated final slot with a newline and preserve every complete row.`
          : `physical slot ${physical} (unverified). Stop writers and restore verified journal bytes before resuming.`);
      }
      offset += Buffer.byteLength(line) + 1;
    }
    throw new Error(`refusing to resume ${this.runId}: ${this.journalPath}, ${slots.join(" ")} Then run \`tickmarkr resume ${this.runId}\`.`);
  }

  phaseStart(taskId: string, phase: TaskPhase, data: Record<string, unknown> = {}): void {
    this.append("phase-start", taskId, { ...data, phase });
  }

  hasPendingPublication(): boolean { return journalPublicationMetadata(this.journalPath) !== undefined; }

  private recoverSplitBookkeeping(): void {
    const path = this.journalPath;
    for (const name of readdirSync(this.dir)) {
      const match = /^journal\.jsonl\.split\.(\d+)$/.exec(name);
      if (!match) continue;
      const offset = Number(match[1]);
      const bytes = optionalBytes(path);
      if (!bytes || offset >= bytes.length) continue;
      const newline = bytes.indexOf(10, offset);
      const prefix = bytes.subarray(0, offset);
      const fragment = bytes.subarray(offset, newline === -1 ? bytes.length : newline);
      const proof = splitBookkeepingProof(path, prefix, fragment);
      if (!proof?.complete) continue;
      const snapshot = classifyJournal(path, prefix);
      const pending = pendingRemovalTransition(this.assertReadableSplit(snapshot));
      if (!pending?.published || pending.published.line !== proof.row.data.rehashLine
          || pending.releaseKey !== proof.row.data.releaseKey) continue;
      if (newline === -1) appendSynced(path, "\n");
      else syncPath(path);
      removeFile(splitPath(path, offset));
      syncPath(this.dir);
    }
  }

  /** Call while holding approval serialization, with append serialization acquired last. */
  recoverPublications(validateAudit?: ValidateResumeAudit, cliApproval = false): void {
    withAppendLock(this.journalPath, () => {
      if (!ownsApprovalSerialization(approvalCheckout(this.journalPath), this.runId)) throw new Error(`approval serialization lost for ${this.runId}`);
      if (cliApproval) this.assertApprovalAllowed();
      finishPublication(this.journalPath, false, validateAudit);
      if (validateAudit) this.recoverSplitBookkeeping();
    });
  }

  read(): JournalEvent[] {
    return readJournalSnapshot(this.journalPath, true).events;
  }

  /** Parsed rows paired with their physical 1-based journal lines (OBS-1178 bindings name lines). */
  readSourced(): { events: JournalEvent[]; lines: number[] } {
    const rows = readJournalSnapshot(this.journalPath, true).sourceRows;
    return { events: rows.map((row) => row.raw as JournalEvent), lines: rows.map((row) => row.sourceIndex + 1) };
  }

  /** OBS-1178: the binding of a task's newest park (or `task-failed`) row — what a decision on it names. */
  newestBinding(taskId: string, event: "task-human" | "task-failed" = "task-human"): DecisionBinding | undefined {
    const { events, lines } = this.readSourced();
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const e = events[i]!;
      if (e.event === event && e.taskId === taskId) return typeof e.ts === "string" ? { line: lines[i]!, ts: e.ts } : undefined;
    }
    return undefined;
  }

  readTracked(): TrackedJournalRow[] {
    return trackJournalRows(this.runId, readJournalSnapshot(this.journalPath, true).sourceRows);
  }

  replayStatuses(): Map<string, TaskStatus> {
    return replayedStatuses(this.read());
  }

  // Phase 46 (RES-01/RES-02): companion replay — derives per-task resume state {attempts, tried,
  // lastAssignment} from EXISTING events only (task-dispatch + consult-verdict + optional v1.24
  // task-approved{release:attempt-cap}). Additive-only: no new required event, no schema change, the
  // status replay above is byte-untouched (corpus criterion 3 is git-diff-provable). Motivated by the
  // 2026-07-11 incident (run-20260711-185020, P43-03): `tickmarkr resume` re-dispatched at attempt 0 on
  // pi:zai/glm-5.2, the exact channel a frontier consult had just banned, because execTask's
  // attempt/tried/assignment state is loop-local and dies with the process while the journal held every fact needed.
  //
  // attempts is a COUNT of task-dispatch events, NEVER max(data.attempt)+1: existing journals'
  // post-resume dispatches restart at 0 (the bug corrupted its own evidence — incident journal L58
  // logged attempt 0 two ms after run-resume). Count === max+1 on clean journals and is truthful on
  // corrupted ones. tried is the ordered dedup of channelKey(assignment) across dispatches (≡ the
  // pre-kill tried list). lastAssignment is the last well-formed dispatched assignment.
  /**
   * OBS-547: the task's latest dispatch IFF a `scope-authoring` event already closed it — the state a
   * crash between that classification and the park that follows it leaves behind. replayResumeState()
   * has already rewound that dispatch, so a resumed gate replay must neither take it back a second time
   * (which erases an EARLIER chargeable attempt) nor attribute the park to the assignment the rewind
   * restored. null ⇒ the latest dispatch is unclassified: today's accounting, unchanged.
   */
  classifiedDispatch(taskId: string): { assignment?: Assignment } | null {
    const latest = newestDispatch(this.read().filter((e) => e.taskId === taskId));
    if (!latest) return null;
    const { dispatch, since, assignment } = latest;
    if (!workerLaunchRefunds([dispatch, ...since], taskId).scopeRewinds.has(dispatch)) return null;
    return assignment ? { assignment } : {};
  }

  replayResumeState(history = this.read()): Map<string, ResumeState> {
    const m = new Map<string, ResumeState>();
    const events = effectiveEvents(history); // OBS-1178: a refused or unsound decision funds no budget
    // Keep the legacy resume-state field aligned with the journal-authoritative prompt-time fold.
    // In particular, a review pass after an uphold must erase the fallback daemon.ts may consult.
    const activeUpheldFeedback = upheldFeedbackByTask(events);
    const turns = workerLaunchRefunds(events);
    const { dispositions: refunds, ignored, scopeRewinds, suspects } = turns;
    const pendingReroute = pendingConsultReroutes(history, events, undefined, turns);
    const consultExclusions = new Map<string, Array<{ adapter: string; verdict: JournalEvent }>>();
    const lastReviewFail = new Map<string, string>(); // OBS-189: newest failed review details per task
    // Row 572 (D-2187 add.668, add.669): only unlaunched, unsettled charges from this engagement
    // are refundable at a halt. A rewind consumes its own dispatch and leaves earlier open charges.
    const openDispatches = new Map<string, number>();
    for (const e of events) {
      if (e.event === "exit-cause" || e.event === "run-start" || e.event === "run-resume") {
        if (e.event === "exit-cause" && e.data.cause === "deliberate") {
          for (const [taskId, count] of openDispatches) {
            m.get(taskId)!.attempts -= count;
          }
        }
        openDispatches.clear();
        continue;
      }
      if (!e.taskId) continue;
      const consulted = consultExclusions.get(e.taskId);
      if (consulted?.length) consultExclusions.set(e.taskId, consulted.filter((x) => !resetsRetryBan(history, e, x.verdict)));
      if (["worker-launch", "worker-result", "gate-result", "task-human", "task-done", "task-failed"].includes(e.event)) {
        openDispatches.delete(e.taskId);
      }
      if (e.event === "gate-result" && e.data.gate === "review" && e.data.pass === false
          && typeof e.data.details === "string") {
        lastReviewFail.set(e.taskId, e.data.details);
      }
      if (e.event === "task-dispatch") {
        let st = m.get(e.taskId);
        if (!st) { st = { attempts: 0, tried: [] }; m.set(e.taskId, st); }
        // A refunded retry or uncharged scope classification consumes no attempt or seat.
        if (ignored.has(e) || scopeRewinds.has(e)) continue;
        openDispatches.set(e.taskId, (openDispatches.get(e.taskId) ?? 0) + 1);
        st.attempts++; // COUNT, never max(data.attempt)+1 — see rationale above
        const parsed = DispatchAssignmentSchema.safeParse(e.data.assignment);
        if (parsed.success) {
          const key = channelKey(parsed.data);
          if (!st.tried.includes(key)) st.tried.push(key);
          if (st.escalated) delete st.escalated[key];
          st.lastAssignment = parsed.data;
        } else {
          // fail closed: malformed assignment still COUNTS (above) but adds nothing to tried and
          // poisons only lastAssignment (a malformed LAST dispatch must not be restored).
          st.lastAssignment = undefined;
        }
      } else if (refunds.has(e) || suspects.has(e)) {
        const st = m.get(e.taskId);
        if (!st) continue;
        if (suspects.has(e) && typeof e.data.channel === "string" && !st.suspectChannels?.includes(e.data.channel)) {
          st.suspectChannels = [...(st.suspectChannels ?? []), e.data.channel];
        }
        if (SAME_SEAT_REQUEUE.has(e.event) || e.event === "bootstrap-retry") {
          const next = DispatchAssignmentSchema.safeParse(e.data.assignment);
          if (next.success) st.lastAssignment = next.data;
        }
        if (e.event === "bootstrap-failover") {
          // OBS-1169: the failover's routing disposition outlives the process too — its escalated
          // siblings stay excluded with their reason, and a crash before the destination's dispatch
          // resumes ON that destination instead of relaunching the exhausted source channel.
          const reason = typeof e.data.reason === "string" ? e.data.reason : "vendor escalated";
          for (const k of Array.isArray(e.data.escalated) ? e.data.escalated : []) {
            if (typeof k === "string" && !st.tried.includes(k)) st.escalated = { ...st.escalated, [k]: reason };
          }
          // The disposition exhausts the source and excludes its whole adapter, sibling or none.
          const from = e.data.from;
          if (typeof from === "string" && !st.tried.includes(from)) st.tried.push(from);
          const adapter = typeof from === "string" ? from.split(":")[0] : undefined;
          if (adapter && !st.escalatedAdapters?.includes(adapter)) st.escalatedAdapters = [...(st.escalatedAdapters ?? []), adapter];
          const to = DispatchAssignmentSchema.safeParse(e.data.toAssignment);
          st.lastAssignment = to.success ? to.data : undefined;
        }
      } else if (e.event === "consult-verdict" && e.data.action === "reroute") {
        // A consult's explicit adapter exclusion survives dispatch and lasts through the same
        // budget as bootstrap exclusions.
        const adapter = e.data.excludeAdapter;
        if (typeof adapter === "string") {
          consultExclusions.set(e.taskId, [...(consultExclusions.get(e.taskId) ?? []), { adapter, verdict: e }]);
        }
      } else if (e.event === "task-approved" && e.data.release === ATTEMPT_CAP_RELEASE) {
        // v1.24 OBS-18: operator released an attempt-cap park. Pre-v1.24 task-approved events have no
        // `release` key ⇒ this branch never fires (corpus criterion: identical statuses + resume state).
        // attempts and tried reset so the daemon's attempt-cap check does not re-park in the same tick
        // and the newly funded engagement starts with a cleared seat list; lastAssignment clears too.
        // OBS-1028: a RECHECK release is deliberately NOT here — it marks no gate satisfied and funds no
        // attempt, so the ladder (attempts AND tried) survives it untouched. Only THIS fresh-budget
        // release resets the ladder, and it resets both halves: a fresh budget on a cleared seat list.
        const st = m.get(e.taskId);
        if (st) {
          openDispatches.delete(e.taskId);
          st.attempts = 0;
          st.tried = [];
          st.lastAssignment = undefined;
          consultExclusions.delete(e.taskId);
          delete st.escalated;
          delete st.escalatedAdapters;
        }
      } else if (e.event === "task-approved" && e.data.release === RECHECK_RELEASE) {
        // OBS-1028: the ladder survives a recheck (attempts AND tried); only the seat memory is cleared
        // so a red battery's next dispatch is picked over the exclusions instead of restoring the parked seat.
        const st = m.get(e.taskId);
        if (st) st.lastAssignment = undefined;
      } else if (e.event === "task-approved" && e.data.release === REVIEW_UPHELD_RELEASE) {
        // OBS-189: the operator upheld the reviewer. It funds fresh attempts without forgetting tried
        // seats (unlike an attempt-cap fresh-budget release), and carries the newest failed review's
        // details into the funded attempt as its retry brief.
        const st = m.get(e.taskId);
        if (st) {
          openDispatches.delete(e.taskId);
          st.attempts = 0;
          st.lastAssignment = undefined;
          const details = lastReviewFail.get(e.taskId);
          if (details) st.upheldFeedback = details;
        }
      }
    }
    // Clear an assignment that still needs to reroute. Legacy verdicts identify it implicitly.
    for (const [taskId, verdict] of pendingReroute) {
      const st = m.get(taskId);
      const banned = verdict.data.bannedChannel;
      if (st && typeof banned === "string") st.rerouteBan = banned;
      if (st?.lastAssignment) {
        const key = channelKey(st.lastAssignment);
        if (typeof banned !== "string" || channelRouteIdentity(banned) === channelRouteIdentity(key)) {
          if (!st.tried.includes(key)) st.tried.push(key);
          st.lastAssignment = undefined;
        }
      }
    }
    for (const [taskId, excluded] of consultExclusions) {
      const st = m.get(taskId);
      const adapters = [...new Set(excluded.map((x) => x.adapter))];
      if (st && adapters.length) st.consultAdapters = adapters;
    }
    for (const [taskId, st] of m) {
      const feedback = activeUpheldFeedback.get(taskId);
      if (feedback) st.upheldFeedback = feedback;
      else delete st.upheldFeedback;
    }
    return m;
  }

  // OBS-130/OBS-571: only an explicit approval grants gate authority; recreation consumes
  // its immediate enactment. Retain the newest non-tool waiver's subject separately so a later
  // recheck may carry it. Tool waivers never survive recheck. The daemon supplies the recreated
  // subject before using a carried waiver; absent that, replay can only compare journaled subjects.
  // With `tasks`, a waiver given for a task that has since become another one (`decidedOn`) satisfies nothing.
  replaySatisfiedGates(currentSubjects?: ReadonlyMap<string, string>, tasks: readonly Task[] = []): Map<string, GateName> {
    const now = new Map(tasks.map((task) => [task.id, task]));
    const satisfied = new Map<string, GateName>();
    const failedSubjects = new Map<string, Map<string, string>>();
    const subjects = new Map<string, string>();
    // One standing waiver per task is the ceiling: a newer waive replaces the older gate.
    const waivers = new Map<string, { gate: GateName; subject: string }>();
    const carryable = new Set<GateName>(["review", "scope", "evidence", "acceptance"]);
    const events = this.read();
    const { effective, lines } = foldDecisions(events);
    const history = events.filter((row, index) => {
      if (row.event !== "task-approved") return true;
      const line = physicalLine(events, index);
      const decision = lines.get(line);
      // A sound intervening decision can end waiver carry even when a later
      // recheck has superseded its pending action.
      return effective.has(line) || (decision?.state === "superseded" && decision.action.authority !== "inert");
    });
    for (const e of workerRoutingEvents(history)) {
      if (!e.taskId) continue;
      if (e.event === "task-dispatch") {
        failedSubjects.delete(e.taskId);
        subjects.delete(e.taskId);
        waivers.delete(e.taskId);
        satisfied.delete(e.taskId);
      }
      if (e.event === "gate-result") {
        const commit = typeof e.data.commit === "string" && e.data.commit ? e.data.commit : undefined;
        if (commit) subjects.set(e.taskId, commit);
        else subjects.delete(e.taskId);
        if (waivers.has(e.taskId) && waivers.get(e.taskId)!.subject !== commit) {
          waivers.delete(e.taskId);
        }
        if (typeof e.data.gate === "string") {
          const failed = failedSubjects.get(e.taskId) ?? new Map<string, string>();
          // Row 418: a no-verdict review is a failed review a waive may carry, as a pass:false one is.
          if (commit && (e.data.pass === false || noVerdictReview(e.data))) failed.set(e.data.gate, commit);
          else failed.delete(e.data.gate);
          failedSubjects.set(e.taskId, failed);
        }
      }
      if (e.event === "worktree-recreation") {
        satisfied.delete(e.taskId);
        continue;
      }
      if (e.event === "task-approved") {
        satisfied.delete(e.taskId);
        if (e.data.release === RECHECK_RELEASE) {
          const waiver = waivers.get(e.taskId);
          const subject = currentSubjects?.get(e.taskId) ?? subjects.get(e.taskId);
          if (waiver && waiver.subject === subject) satisfied.set(e.taskId, waiver.gate);
          continue;
        }
        waivers.delete(e.taskId);
        if (e.data.release === GATE_SATISFIED_RELEASE && decidedOn(e, now.get(e.taskId), events)
            && typeof e.data.gate === "string"
            && (GATE_NAMES as readonly string[]).includes(e.data.gate)) {
          satisfied.set(e.taskId, e.data.gate as GateName);
          const gate = e.data.gate as GateName;
          const subject = failedSubjects.get(e.taskId)?.get(gate);
          if (carryable.has(gate) && subject && subject === subjects.get(e.taskId)) {
            waivers.set(e.taskId, { gate, subject });
          }
        }
      }
    }
    return satisfied;
  }

  // T15: replay completed measurements from the CURRENT worker attempt. A later task-dispatch starts
  // a new attempt and erases every older result; a result naming a different commit starts a new
  // commit-scoped set. Last result per gate wins, so a later failure retracts a pass and a later pass
  // can replace a failure. Missing/malformed commit or gate data is inert and therefore never skipped.
  // This fold never derives satisfaction from task-approved: failed-gate authority belongs
  // exclusively to replaySatisfiedGates(), whose typed release-marker contract above is unchanged.
  replayCurrentAttemptGateResults(): Map<string, CurrentAttemptGateReplay> {
    const replay = new Map<string, CurrentAttemptGateReplay>();
    for (const e of workerRoutingEvents(effectiveEvents(this.read()))) {
      if (!e.taskId) continue;
      if (e.event === "task-dispatch") {
        replay.delete(e.taskId);
        continue;
      }
      // Releases that buy another worker deliberately end the attempt whose measurements preceded
      // them. An untyped approval and gate-satisfied stay in their own authority semantics: neither
      // can turn a failure into observed green here.
      if (e.event === "task-approved"
          && (e.data.release === ATTEMPT_CAP_RELEASE || e.data.release === RECHECK_RELEASE
            || e.data.release === REVIEW_UPHELD_RELEASE)) {
        replay.delete(e.taskId);
        continue;
      }
      if (e.event !== "gate-result") continue;
      if (typeof e.data.commit !== "string" || typeof e.data.gate !== "string"
          || !(GATE_NAMES as readonly string[]).includes(e.data.gate)) {
        replay.delete(e.taskId); // a newer unattributable verdict invalidates the older candidate
        continue;
      }
      let state = replay.get(e.taskId);
      if (!state || state.commit !== e.data.commit) {
        state = { commit: e.data.commit, results: new Map() };
        replay.set(e.taskId, state);
      }
      // A selected-test green is explicitly a screen, never the merge verdict. Only its later
      // fullSuite replacement may survive a restart as a satisfied test gate.
      const incompleteTest = e.data.gate === "test" && Array.isArray(e.data.selectedTests)
        && e.data.fullSuite !== true;
      const satisfied = !incompleteTest
        && (e.data.pass === true || e.data.skipped === true) && e.data.infra !== true;
      state.results.set(e.data.gate as GateName, satisfied);
    }
    return replay;
  }

  // v1.71 OBS-119: run-wide exclusion fold — same replay discipline as replayResumeState().
  // channel-exclusion is the typed event; dead-channel-failover.from is the pre-v1.71 compat seam.
  // Queue row 397 (D-2187 add.23): `resume --readmit` appends one channel-readmit row per channel BEFORE the
  // replay, which applies rows in journal order — a readmit removes the channel, a later exclusion adds it again.
  replayExcludedChannels(readmit: readonly string[] = []): Set<string> {
    for (const channel of readmit) this.append("channel-readmit", undefined, { channel });
    const excluded = new Set<string>();
    for (const e of this.read()) {
      // OBS-1010: an in-run no-trailer demotion is a WORKER exclusion too; review-pool-demotion is
      // the reviewer seat's own fold (daemon demotedReviewers) and never benches the worker channel.
      if ((e.event === "channel-exclusion" || e.event === "channel-demotion") && typeof e.data.channel === "string") {
        excluded.add(e.data.channel);
      } else if (e.event === "dead-channel-failover" && typeof e.data.from === "string") {
        excluded.add(e.data.from);
      } else if (e.event === "channel-readmit" && typeof e.data.channel === "string") {
        excluded.delete(e.data.channel);
      }
    }
    return excluded;
  }

  telemetry(row: TelemetryRow): void {
    // T3 secret redaction: same persistence seam as append — credential-free rows are byte-identical.
    appendFileSync(join(this.dir, "telemetry.jsonl"), redactSecrets(JSON.stringify(row)) + "\n");
  }

  // Per-run task rows stay byte-compatible for legacy readers (report and task-level test helpers).
  // Judge rows share telemetry.jsonl but have a dedicated reader so their earlier gate-time ordering
  // cannot make a find(taskId) caller mistake invocation evidence for the later terminal task row.
  readTelemetry(): TelemetryRow[] {
    return readJsonl(join(this.dir, "telemetry.jsonl"))
      .filter((row) => !(row && typeof row === "object" && "kind" in row && row.kind === "judge")) as TelemetryRow[];
  }

  readJudgeTelemetry(): TelemetryRow[] {
    return readJsonl(join(this.dir, "telemetry.jsonl"))
      .filter((row) => row && typeof row === "object" && "kind" in row && row.kind === "judge") as TelemetryRow[];
  }
}

// ── C1 (v2.6.4): owed checks ─────────────────────────────────────────────────────────────────────
// A waiver accepts risk on ONE immutable subject. The same task-approved row that satisfies the gate
// carries the obligation it leaves behind: run, task, gate, the exact base..head range and its
// canonical subject, the acceptance criteria, the run-derived lifetime patch authors, the cause and
// the evidence that would discharge it. The fold below is the only reader. It keeps every waiver as
// accepted-risk history, subtracts a discharge only while its proof still revalidates, and answers
// "unknown" — never zero — for a waiver without a well-formed obligation or a proof that no longer holds.

export const OWED_CHECK_VERSION = 1 as const;
export const OWED_DISCHARGE_EVENT = "owed-check-discharged" as const;
/** Row 339 (D-2181 D5): one owed check closed by a verified fix on a range containing it — never a discharge. */
export const OWED_SUPERSEDE_EVENT = "owed-check-superseded" as const;

export interface OwedCheck {
  version: typeof OWED_CHECK_VERSION;
  id: string;
  runId: string;
  taskId: string;
  gate: GateName;
  /** The immutable range the waived gate measured, and its canonical subject (daemon gateCommitSubject). */
  base: string;
  head: string;
  subject: string;
  /** Verbatim (whitespace-sensitive) patch identity of the whole range and of each commit, in order — the integration mapping key. */
  patch: string;
  patches: string[];
  criteria: string;
  /** The task's file scope at waive time: a discharge gates exactly this allowlist, never a wider one. */
  files: string[];
  authors: string[];
  /** The channels this repository's adapters declared under its config at waive time (key → vendor):
   *  the only seats a review discharge's reviewer and author channels may resolve to. */
  declared: ChannelFact[];
  cause: string;
  evidence: string;
  disposition: "accepted-risk";
  known: boolean;
  unknownReason?: string;
}

export interface OwedFold {
  known: boolean;
  debt: number | "unknown";
  outstanding: OwedCheck[];
  acceptedRisk: OwedCheck[];
  discharged: string[];
  /** Row 339 (D-2181 D5): checks closed by a validated supersede, with the fixing head and verify record.
   *  Omitted when empty, so legacy and manual producers never invent supersede history. */
  superseded?: OwedSupersede[];
  unknown: Array<{ taskId?: string; gate?: string; reason: string }>;
}

export interface OwedSupersede { id: string; head: string; artifactPath: string; artifactSha256: string }

// v2.6.7 T4: every owed-identity git call runs the uncached trust check and the forced child config, and its
// diff-producing verbs never run an external diff or textconv driver; a refusal throws, so the fold is unknown.
const NO_DRIVERS = new Set(["diff", "show", "log"]);
// Queue row 284: a read runs no configured program — log.showSignature makes log/show run gpg.program on a signed
// commit, and a renormalizing merge-tree runs every clean filter; a merge that needed renormalization stays outstanding.
const OWED_CONFIG = ["-c", "log.showSignature=false", "-c", "merge.renormalize=false"];
// Row 339 (D-2181 D5): an IMMUTABLE read takes commit ancestry from the content-addressed commit objects alone.
// Replace refs, the legacy graft file and the commit-graph cache can each rewrite a commit's parents without changing
// its id, so none is consulted: a proof (and its memo) never rests on an overlay that can be added or removed.
const IMMUTABLE_CONFIG = ["-c", "core.commitGraph=false"];
const IMMUTABLE_ENV = { GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null" };
const owedGit = (cwd: string, args: string[], input?: string, immutable = false): string => {
  assertGitTrust(cwd);
  const argv = NO_DRIVERS.has(args[0]!) ? [args[0]!, "--no-ext-diff", "--no-textconv", ...args.slice(1)] : args;
  return execFileSync("git", [...OWED_CONFIG, ...(immutable ? IMMUTABLE_CONFIG : []), ...argv], {
    // Queue row 287: missing promisor objects fail closed without running a lazy-fetch transport.
    cwd, env: { ...protectedGitEnv(process.env), GIT_NO_LAZY_FETCH: "1", ...(immutable ? IMMUTABLE_ENV : {}) }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    ...(input === undefined ? { stdio: ["ignore", "pipe", "pipe"] } : { input }),
  });
};
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

export const owedCriteria = (acceptance: unknown): string => sha256(JSON.stringify(acceptance));

/** The daemon's canonical gate subject for base..head (daemon.ts gateCommitSubject), byte for byte. */
export const owedSubject = (cwd: string, base: string, head: string): string =>
  sha256(owedGit(cwd, ["log", "--reverse", "--format=%T%x00%an%x00%ae%x00%cn%x00%ce%x00%B%x1e", `${base}..${head}`]));

// Ownership joins on --stable ids (whitespace-blind: a re-indented carry keeps its author, which only
// widens exclusions). Range identity uses --verbatim: re-indented content is a different program.
const patchIdOf = (cwd: string, diff: string, mode: "--stable" | "--verbatim" = "--stable"): string | undefined =>
  owedGit(cwd, ["patch-id", mode], diff).trim().split(/\s+/)[0] || undefined;

/** Ordered verbatim patch ids of the commits in base..head; an empty commit authored no patch. */
export const rangePatches = (cwd: string, base: string, head: string): string[] =>
  owedGit(cwd, ["rev-list", "--reverse", `${base}..${head}`]).trim().split("\n").filter(Boolean)
    .map((commit) => patchIdOf(cwd, owedGit(cwd, ["show", "--format=", "--binary", commit]), "--verbatim"))
    .filter((id): id is string => id !== undefined);

/** Verbatim patch identity of the whole change base..head introduces. */
export const rangePatch = (cwd: string, base: string, head: string): string =>
  patchIdOf(cwd, owedGit(cwd, ["diff", "--binary", base, head]), "--verbatim") ?? "empty";

const COMMIT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * `head` is the task's own recorded integration merge of the obligation's range — exactly. Its first
 * parent is `mergeBase`; its second parent replays the waived history source tree for source tree from
 * a base with the waived base's tree (a carry may mint new commit objects, never new content — and
 * patch ids alone ignore where a hunk lands); its tree is git's own clean merge of the two (no
 * resolution, no amend); and it introduced the same ordered verbatim patch series and total patch.
 * Squashed, reordered, relocated, re-indented, reverted or conflict-resolved history fails one of
 * these and is refused as ambiguous; containment never counts.
 * Both verify (before discharging) and the fold (re-reading every discharge) decide through here.
 */
export function integrationMapped(cwd: string, events: readonly JournalEvent[], o: OwedCheck, mergeBase: unknown, head: unknown, memo?: OwedProofMemo): boolean {
  if (typeof mergeBase !== "string" || typeof head !== "string" || !COMMIT_ID.test(mergeBase) || !COMMIT_ID.test(head)) return false;
  if (!events.some((e) => e.event === "merge" && e.taskId === o.taskId && e.data.commit === head)) return false;
  // queue row 280: merge-tree executes any configured merge driver (protectedGitEnv neutralizes only hooks and
  // fsmonitor), so with one configured anywhere in the effective config the merge stays unproven: outstanding.
  // Checked before the memo, so a proof cached before a driver was configured never answers for it.
  if (mergeDriverConfigured(cwd)) return false;
  // Only the git component is memoised, and only a completed proof: commit ids name immutable history,
  // so the key is the obligation's id and recorded range facts plus the claimed mergeBase..head. A refusal
  // or git failure (a shallow or partial object store can refuse a range it later proves) is never cached
  // and is re-proved next fold. The merge-row eligibility above is rechecked on every fold.
  const key = JSON.stringify([o.id, mergeBase, head, o.base, o.head, o.patch, o.patches]);
  if (memo?.has(key)) return true;
  const proved = integrationProved(cwd, o, mergeBase, head);
  if (proved) memo?.add(key);
  return proved;
}

/** I2: a caller-scoped set of completed integration re-proofs (see integrationMapped); absent, every fold re-proves. */
export type OwedProofMemo = Set<string>;

// `.*`: git accepts and selects a driver with an empty name (`merge..driver`, `merge=`). An unreadable config counts
// as configured: the merge stays unproven.
function mergeDriverConfigured(cwd: string): boolean {
  try {
    return owedGit(cwd, ["config", "--list", "--name-only", "-z"]).split("\0").some((key) => /^merge\..*\.driver$/s.test(key));
  } catch {
    return true;
  }
}

function integrationProved(cwd: string, o: OwedCheck, mergeBase: string, head: string): boolean {
  try {
    const parents = owedGit(cwd, ["show", "-s", "--format=%P", head]).trim().split(" ");
    if (parents.length !== 2 || parents[0] !== mergeBase) return false;
    const [, carried] = parents as [string, string];
    const tree = (rev: string) => owedGit(cwd, ["rev-parse", `${rev}^{tree}`]).trim();
    const trees = (from: string, to: string) => owedGit(cwd, ["log", "--reverse", "--format=%T", `${from}..${to}`]).trim();
    if (tree(owedGit(cwd, ["merge-base", mergeBase, carried]).trim()) !== tree(o.base) || trees(mergeBase, carried) !== trees(o.base, o.head)) return false;
    // A conflicted merge-tree exits 1 and throws; a clean one prints its tree first. integrationMapped refused a
    // configured merge driver before calling here (queue row 280).
    if (owedGit(cwd, ["merge-tree", "--write-tree", mergeBase, carried]).trim().split("\n")[0] !== tree(head)) return false;
    const series = rangePatches(cwd, mergeBase, carried);
    return series.length === o.patches.length && series.every((id, i) => id === o.patches[i])
      && rangePatch(cwd, mergeBase, head) === o.patch;
  } catch {
    return false;
  }
}

export type SupersedeContainment = { ok: true } | { ok: false; unreadable: boolean; reason: string };

/**
 * Row 339 (D-2181 D5): a supersede's range CONTAINS the owed one — the measured mergeBase is an ancestor of (or
 * equals) the owed base AND the owed head is an ancestor of (or equals) the fixing head — read through protected
 * git with no lazy fetch, from the commit objects alone (no replace ref, graft or commit-graph overlay). All four ids
 * must resolve to readable commits; `merge-base --is-ancestor` exit 1 is a
 * refusal and any other failure is unreadable history, never yes. Containment is commit ancestry, never patch
 * resemblance. As integrationMapped does, only a completed proof is memoised, keyed on the immutable tuple, and
 * trust is re-derived before a memo can answer; a refusal or unreadable object is re-proved next time.
 */
export function supersedeContainment(cwd: string, owed: { base: string; head: string }, mergeBase: unknown, head: unknown, memo?: OwedProofMemo): SupersedeContainment {
  const ids = [owed.base, owed.head, mergeBase, head];
  if (!ids.every((id): id is string => typeof id === "string" && COMMIT_ID.test(id))) {
    return { ok: false, unreadable: true, reason: "unreadable history: a range end is not a commit id" };
  }
  const [base, owedHead, measured, fixing] = ids as [string, string, string, string];
  const ancestor = (a: string, b: string): boolean => {
    try { owedGit(cwd, ["merge-base", "--is-ancestor", a, b], undefined, true); return true; } catch (error) {
      if ((error as { status?: unknown }).status === 1) return false;
      throw error;
    }
  };
  try {
    assertGitTrust(cwd);
    const key = JSON.stringify(["supersede", base, owedHead, measured, fixing]);
    if (memo?.has(key)) return { ok: true };
    for (const id of ids as string[]) {
      if (owedGit(cwd, ["rev-parse", "--verify", "--quiet", `${id}^{commit}`], undefined, true).trim() !== id) throw new Error(`${id} is not a readable commit`);
    }
    if (!ancestor(measured, base)) return { ok: false, unreadable: false, reason: `the measured base ${measured} does not precede the owed base ${base}` };
    if (!ancestor(owedHead, fixing)) return { ok: false, unreadable: false, reason: `the owed head ${owedHead} is not an ancestor of ${fixing}` };
    memo?.add(key);
    return { ok: true };
  } catch (error) {
    return { ok: false, unreadable: true, reason: `unreadable history (${String(error).split("\n")[0]})` };
  }
}

/**
 * Lifetime patch authors of base..head, read from the run: the daemon's subjectAuthors fold
 * (daemon.ts, not exported and not this task's to edit) restated synchronously so the waive row is
 * written without yielding. Recreation rows name SOURCE hashes, so ownership joins by stable patch
 * identity across changed commit objects; a gate-only restore (resume-restore's seat, a recreation
 * after work started) never becomes an author. Unreadable history names an unknown author.
 */
export function owedAuthors(events: readonly JournalEvent[], taskId: string, cwd: string, base: string, head: string): string[] {
  const cache = new Map<string, string | undefined>();
  const patches = (commits: readonly string[]): Set<string> => {
    const ids = new Set<string>();
    for (const commit of commits) {
      if (!cache.has(commit)) cache.set(commit, patchIdOf(cwd, owedGit(cwd, ["show", "--format=", "--binary", commit])));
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
      const preserved = [row.data.ref, row.data.preservedRef].find((v): v is string => typeof v === "string" && v.startsWith("refs/tickmarkr/preserved/"));
      if (preserved) {
        const [commit, subject, trailer] = owedGit(cwd, ["show", "-s", `--format=%H%n%s%n%(trailers:key=${PRESERVE_PRODUCER_TRAILER},valueonly)`, `${preserved}^{commit}`]).trim().split("\n");
        if (commit && subject === PRESERVE_COMMIT_SUBJECT) {
          const owner = typeof row.data.producer === "string" ? row.data.producer
            : trailer?.trim().replace(/ attempt \d+$/, "") || "unknown author (legacy unattributed preservation)";
          for (const id of patches([commit])) {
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
        const carried = patches(Array.isArray(row.data.carried) ? row.data.carried as string[] : []);
        attribute(carried, awaitingCarry ? previous : current);
        if (awaitingCarry && current) current.incoming = carried;
        awaitingCarry = false;
      } else if (["worker-launch", "worker-result", "gate-result", "task-human"].includes(row.event)) {
        awaitingCarry = false;
      }
    }
    const subject = patches(owedGit(cwd, ["rev-list", "--reverse", `${base}..${head}`]).trim().split("\n").filter(Boolean));
    attribute(subject, current);
    return [...new Set([...subject].flatMap((id) => [...(owners.get(id) ?? [])]))].sort();
  } catch (error) {
    return [`unknown author (${String(error).split("\n")[0]})`];
  }
}

/**
 * The obligation a waive of `gate` leaves on the task branch's current range. Synchronous on purpose:
 * approve writes it into the waive row under the approval serialization without yielding, so a live
 * daemon's boundary sees the same single append it always did. Anything not bound exactly — the
 * waived row measured another subject, unreadable refs, unresolved authors, unreadable criteria — is
 * recorded, never guessed, as known: false.
 */
export function captureOwedCheck(input: {
  cwd: string; runId: string; taskId: string; gate: GateName; cause: string;
  acceptance: unknown; files: unknown; declared: readonly ChannelFact[] | undefined;
  taskRef: string; integrationRef: string; events: readonly JournalEvent[];
}): OwedCheck {
  const { cwd, runId, taskId, gate, events } = input;
  let base = "unknown", head = "unknown", subject = "unknown", patch = "unknown";
  let patches: string[] = [];
  let authors: string[] = [];
  let unknownReason: string | undefined;
  try {
    head = owedGit(cwd, ["rev-parse", "--verify", `${input.taskRef}^{commit}`]).trim();
    base = owedGit(cwd, ["merge-base", input.integrationRef, head]).trim();
    subject = owedSubject(cwd, base, head);
    const measured = [...events].reverse().find((e) => e.taskId === taskId && e.event === "gate-result" && e.data.gate === gate);
    if (measured?.data.commit !== subject) {
      throw new Error(`the waived ${gate} row measured ${String(measured?.data.commit ?? "no subject")}, not ${input.taskRef}'s range`);
    }
    patches = rangePatches(cwd, base, head);
    patch = rangePatch(cwd, base, head);
    authors = owedAuthors(events, taskId, cwd, base, head);
    if (!authors.length || authors.some((a) => a.startsWith("unknown"))) throw new Error(`unresolved patch authors: ${authors.join(", ") || "none"}`);
  } catch (error) {
    unknownReason = (error instanceof Error ? error.message : String(error)).split("\n")[0];
  }
  if (!Array.isArray(input.acceptance)) unknownReason ??= "task acceptance criteria unreadable";
  const files = Array.isArray(input.files) && input.files.every((f) => typeof f === "string") ? input.files as string[] : undefined;
  if (!files) unknownReason ??= "task file scope unreadable";
  if (!input.declared?.length) unknownReason ??= "declared channels unreadable";
  const criteria = Array.isArray(input.acceptance) ? owedCriteria(input.acceptance) : "unknown";
  return {
    version: OWED_CHECK_VERSION,
    id: sha256(JSON.stringify([runId, taskId, gate, base, head, subject, criteria])).slice(0, 16),
    runId, taskId, gate, base, head, subject, patch, patches, criteria, files: files ?? [], authors,
    declared: [...(input.declared ?? [])].map(({ key, vendor }) => ({ key, vendor })), cause: input.cause,
    evidence: `tickmarkr verify --base ${base} --task ${taskId} --record ${runId}: ${gate} passing on ${base}..${head} or on its recorded integration merge, reviewed outside the authors' vendors`,
    disposition: "accepted-risk",
    known: unknownReason === undefined,
    ...(unknownReason === undefined ? {} : { unknownReason }),
  };
}

/** A bound fact: a non-empty string that capture did not record as unknown. */
const isBound = (v: unknown): v is string => typeof v === "string" && v !== "" && !v.startsWith("unknown");

/** Every required field present and well-typed; anything else is malformed evidence, never a known check. */
const isOwedCheck = (value: unknown, taskId: string | undefined, gate: unknown): value is OwedCheck => {
  if (typeof value !== "object" || value === null) return false;
  const o = value as Record<string, unknown>;
  return o.version === OWED_CHECK_VERSION && o.known === true && o.disposition === "accepted-risk"
    && o.taskId === taskId && o.gate === gate && (GATE_NAMES as readonly unknown[]).includes(o.gate)
    && [o.id, o.runId, o.taskId, o.base, o.head, o.subject, o.patch, o.criteria].every(isBound)
    && typeof o.cause === "string" && typeof o.evidence === "string"
    && Array.isArray(o.patches) && o.patches.every(isBound)
    && Array.isArray(o.authors) && o.authors.length > 0 && o.authors.every(isBound)
    && Array.isArray(o.files) && o.files.every((f) => typeof f === "string")
    && Array.isArray(o.declared) && o.declared.length > 0 && o.declared.every(isChannelFact);
};

export type ChannelFact = { key: string; vendor: string };
const providerOf = (fact: ChannelFact): string => modelProvider(fact.key.slice(fact.key.indexOf(":") + 1), fact.vendor);
/** A resolved channel: an `adapter:model` key and a bound vendor — never an empty or placeholder claim. */
const isChannelFact = (f: unknown): f is ChannelFact => typeof f === "object" && f !== null
  && typeof (f as ChannelFact).key === "string" && /^[^:\s]+:\S+$/.test((f as ChannelFact).key) && isBound((f as ChannelFact).vendor);

/**
 * The trusted channel identities, key → vendors: what this repository's adapters declared under its config
 * when the waive was written, recorded on the obligation by approve. Declaration, not doctor health — a
 * later logout does not revoke a proof, but a seat not declared (or declared under another vendor) never
 * resolved. Read from the row, the fold resolves identically in every process and every checkout.
 */
const declaredVendors = (o: OwedCheck): Map<string, Set<string>> => {
  const vendors = new Map<string, Set<string>>();
  for (const c of o.declared) vendors.set(c.key, (vendors.get(c.key) ?? new Set()).add(c.vendor));
  return vendors;
};

/** Why a discharge row no longer proves its obligation, re-read from its artifact; undefined when it does. */
function dischargeProblem(row: JournalEvent, o: OwedCheck, events: readonly JournalEvent[], cwd: string, memo?: OwedProofMemo): string | undefined {
  const d = row.data;
  const supersede = row.event === OWED_SUPERSEDE_EVENT;
  if (row.taskId !== o.taskId) return "discharge names another task";
  if (d.criteria !== o.criteria) return "discharge proved other criteria";
  if (supersede) {
    // Row 339 (D-2181 D5): exactly this one check and its own gate, its containment re-proved from git (or a
    // memoised immutable proof) on every fold — never taken from the row's claims.
    if (d.mapping !== "supersede" || !Array.isArray(d.ids) || d.ids.length !== 1 || JSON.stringify(d.gates) !== JSON.stringify([o.gate])) {
      return "supersede does not bind the obligation's one check and gate";
    }
    const contained = supersedeContainment(cwd, o, d.mergeBase, d.head, memo);
    if (!contained.ok) return `supersede range does not contain the obligation: ${contained.reason}`;
  } else {
    const exact = d.mapping === "exact" && d.mergeBase === o.base && d.head === o.head;
    // The integration mapping is re-proved from git on every fold, never taken from the row's claims.
    const integration = d.mapping === "integration" && integrationMapped(cwd, events, o, d.mergeBase, d.head, memo);
    if (!exact && !integration) return "discharge range does not bind the obligation";
  }
  let artifact: { head?: unknown; mergeBase?: unknown; green?: unknown; files?: unknown; criteria?: unknown; gateRows?: unknown; fixAuthors?: unknown };
  try {
    let artifactPath = String(d.artifactPath);
    if (!isAbsolute(artifactPath)) {
      // Queue row 31 / D-2134: resolve within the obligation's own run, with common-root fallback
      // only when that run is absent locally; legacy absolute paths keep their original meaning.
      const id = parseRunId(o.runId);
      const localRun = join(runsDir(cwd), id);
      const runDir = existsSync(localRun) ? localRun : join(runsDir(dirname(trustedCommonDir(cwd))), id);
      artifactPath = join(runDir, artifactPath);
    }
    const bytes = readFileSync(artifactPath);
    if (createHash("sha256").update(bytes).digest("hex") !== d.artifactSha256) return "artifact hash mismatch";
    artifact = JSON.parse(bytes.toString("utf8")) ?? {};
  } catch {
    return "artifact unavailable";
  }
  if (artifact.head !== d.head || artifact.mergeBase !== d.mergeBase) return "artifact measured another range";
  if (artifact.green !== true) return "artifact verdict is not green";
  // The criteria the hash-bound evidence itself measured: the row's claim alone only repeats the obligation.
  if (artifact.criteria !== o.criteria) return "artifact measured other criteria";
  // The scope the waived task declared, exactly: a wider allowlist (--files '*') is weakened evidence.
  if (JSON.stringify(artifact.files) !== JSON.stringify(o.files)) return "artifact gated another file scope";
  const rows = (Array.isArray(artifact.gateRows) ? artifact.gateRows : []) as GateRowFact[];
  const gateRow = rows.find((r) => r?.gate === o.gate && r.pass === true && r.meta?.skipped !== true);
  if (!gateRow) return `artifact holds no passing ${o.gate} row`;
  // Row 339 (D-2181 D5): the fixer resolved once, at verify time. A fact is accepted only well formed (the human
  // sentinel included) and byte-equal to the hash-bound artifact's — never re-resolved against config or doctor.
  let fixers: ChannelFact[] = [];
  if (supersede) {
    if (!Array.isArray(d.fixAuthors) || !d.fixAuthors.length || !d.fixAuthors.every(isChannelFact)) return "malformed fixing-author facts";
    if (JSON.stringify(d.fixAuthors) !== JSON.stringify(artifact.fixAuthors)) return "artifact verified another fixing author";
    fixers = d.fixAuthors;
  }
  // Row 339 (D-2181 D5): a supersede's independent review is re-validated on EVERY fold whatever gate it owes — the
  // reviewer resolved from the row AND the artifact's passing review row, outside the original and fixing authors.
  // An ordinary discharge keeps its review-gate-only check.
  if (o.gate === "review" || supersede) {
    const reviewRow = o.gate === "review" ? gateRow : rows.find((r) => r?.gate === "review" && r.pass === true && r.meta?.skipped !== true);
    if (!reviewRow) return "artifact holds no passing review row";
    const reviewer = d.reviewer;
    const authors = Array.isArray(d.authorChannels) ? d.authorChannels as unknown[] : [];
    // The row's reviewer must be the seat the hash-bound review row recorded — key, vendor and provider.
    if (!isChannelFact(reviewer) || reviewRow.meta?.reviewer !== reviewer.key || reviewRow.meta.vendor !== reviewer.vendor
      || reviewRow.meta.provider !== providerOf(reviewer)) return "unresolved reviewer";
    // ...and a channel the waive recorded as declared under exactly that vendor: agreement between the row
    // and the artifact only repeats a claim, so identity and vendor resolve against the obligation's own.
    const declared = declaredVendors(o);
    const resolves = (f: ChannelFact) => { const v = declared.get(f.key); return v?.size === 1 && v.has(f.vendor); };
    // An author key stays excluded whatever vendor any row claims for it.
    if (o.authors.includes(reviewer.key)) return "same-vendor reviewer (the reviewer is a recorded patch author)";
    if (!resolves(reviewer)) return "unresolved reviewer (no declared channel with that identity and vendor)";
    if (!authors.every(isChannelFact) || !o.authors.every((key) => authors.some((a) => a.key === key))) return "unresolved author channel";
    if (authors.some((a) => authors.some((b) => a.key === b.key && a.vendor !== b.vendor))) return "unresolved author channel (inconsistent vendor claims)";
    if (!authors.every(resolves)) return "unresolved author channel (no declared channel with that identity and vendor)";
    if (authors.some((a) => a.vendor === reviewer.vendor || providerOf(a) === providerOf(reviewer))) return "same-vendor reviewer";
    if (fixers.some((f) => f.key === reviewer.key || f.vendor === reviewer.vendor || providerOf(f) === providerOf(reviewer))) {
      return "same-vendor reviewer (the reviewer matches a fixing author)";
    }
  }
  return undefined;
}
type GateRowFact = { gate?: unknown; pass?: unknown; meta?: { skipped?: unknown; reviewer?: unknown; vendor?: unknown; provider?: unknown } };

/**
 * The CURRENT owed-check fold: accepted-risk history, outstanding debt, and whether it is known.
 * `cwd` is any checkout of the run's repository (integration discharges are re-proved from git).
 * It never throws: a fold that cannot be computed is unknown debt, not a crash and never zero.
 * `memo` (I2, optional): a store-scoped table reusing the immutable git re-proof of an integration mapping
 * (and, row 339 / D-2181 D5, of a supersede's containment) across folds; every artifact, hash, criteria,
 * reviewer and fixing-author condition is still re-read on every fold.
 */
export function foldOwedChecks(events: readonly JournalEvent[], cwd: string, memo?: OwedProofMemo): OwedFold {
  let fold: OwedFold;
  try {
    fold = foldOwedChecksOrThrow(events, cwd, memo);
  } catch (error) {
    fold = { known: false, debt: "unknown", outstanding: [], acceptedRisk: [], discharged: [], unknown: [{ reason: `owed-check fold failed: ${String(error).split("\n")[0]}` }] };
  }
  // A fatal run-end never finished its checks: its debt is unknown and the crash leads the reasons, never 0.
  const fatal = fatalRunEndCause(events);
  return fatal ? { ...fold, known: false, debt: "unknown", unknown: [{ reason: `fatal run-end — ${fatal}` }, ...fold.unknown] } : fold;
}

function foldOwedChecksOrThrow(events: readonly JournalEvent[], cwd: string, memo?: OwedProofMemo): OwedFold {
  // v2.6.7 T4 (G2): checkout trust is re-derived at the fold boundary, before a memoised proof can answer —
  // a memo hit runs no git, so hostile metadata would otherwise ride a clean fold's cached proof to known debt.
  assertGitTrust(cwd);
  const accepted = new Map<string, OwedCheck>();
  const discharged = new Set<string>();
  const superseded = new Map<string, OwedSupersede>();
  const unknown: OwedFold["unknown"] = [];
  // A task can change and have the same work waived again, for the same check: a closure is of the waiver before it, and of that task.
  const waived = new Map(events.flatMap((e) => (e.event === "task-approved" && isOwedCheck(e.data.obligation, e.taskId, e.data.gate) ? [[e.data.obligation.id, e.data.definition]] : [])));
  for (const e of effectiveEvents(events)) {
    if (e.event === "task-approved" && e.data.release === GATE_SATISFIED_RELEASE) {
      const o = e.data.obligation;
      if (isOwedCheck(o, e.taskId, e.data.gate)) {
        if (accepted.has(o.id) && waived.get(o.id) !== e.data.definition) for (const closed of [discharged, superseded]) closed.delete(o.id);
        waived.set(o.id, e.data.definition);
        accepted.set(o.id, o);
      } else {
        const recorded = typeof o === "object" && o !== null ? (o as { unknownReason?: unknown }).unknownReason : undefined;
        unknown.push({ taskId: e.taskId, gate: String(e.data.gate), reason: o === undefined ? "legacy waiver without an owed-check obligation"
          : typeof recorded === "string" ? recorded : "malformed owed-check obligation" });
      }
    } else if (e.event === OWED_DISCHARGE_EVENT || e.event === OWED_SUPERSEDE_EVENT) {
      const named = Array.isArray(e.data.ids) ? e.data.ids as unknown[] : [];
      // Before 2.43.0 a closure did not say for which definition of the task it is (null: its waiver named none).
      const closedFor = (typeof e.data.definitions === "object" && e.data.definitions !== null ? e.data.definitions : {}) as Record<string, unknown>;
      // Not one whose waiver was refused since, nor one closed for another definition of the task than the waiver that counts.
      const ids = named.filter((id) => (accepted.has(String(id)) ? [undefined, waived.get(String(id)) ?? null].includes(closedFor[String(id)]) : !waived.has(String(id))));
      if (named.length && !ids.length) continue;
      const problems = ids.map((id) => {
        const o = accepted.get(String(id));
        return o ? dischargeProblem(e, o, events, cwd, memo) : "discharge names no recorded obligation";
      });
      const problem = ids.length ? problems.find((p) => p !== undefined) : "discharge names no obligation";
      if (problem) unknown.push({ taskId: e.taskId, reason: problem });
      // Row 339 (D-2181 D5): the first valid closure keeps its provenance; a duplicate never subtracts twice.
      else if (e.event === OWED_DISCHARGE_EVENT) { for (const id of ids) if (!superseded.has(String(id))) discharged.add(String(id)); }
      else if (!discharged.has(String(ids[0])) && !superseded.has(String(ids[0]))) {
        superseded.set(String(ids[0]), { id: String(ids[0]), head: String(e.data.head), artifactPath: String(e.data.artifactPath), artifactSha256: String(e.data.artifactSha256) });
      }
    }
  }
  const acceptedRisk = [...accepted.values()];
  const outstanding = acceptedRisk.filter((o) => !discharged.has(o.id) && !superseded.has(o.id));
  const known = unknown.length === 0;
  return { known, debt: known ? outstanding.length : "unknown", outstanding, acceptedRisk, discharged: [...discharged],
    ...(superseded.size ? { superseded: [...superseded.values()] } : {}), unknown };
}
