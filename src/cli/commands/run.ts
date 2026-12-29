import { admitFleet } from "../../fleet/admission.js";
import { routingEvidence } from "../../fleet/inventory.js";
import { parseArgs } from "node:util";
import { ARTIFICIAL_ANALYSIS_KEY_NAME } from "../../adapters/catalog-remote.js";
import { downEndpoints, type EndpointSeam } from "../../adapters/provider-endpoint.js";
import { allAdapters } from "../../adapters/registry.js";
import { ROUTING_MODES, type RoutingMode } from "../../config/config.js";
import { captureHost, parseDriverOverride, pickDriver, preflightHostDriver } from "../../drivers/index.js";
import type { ExecutorDriver } from "../../drivers/types.js";
import { loadGraph, onDiskSpecHash, readCompileRefusal } from "../../graph/graph.js";
import { type TaskStatus } from "../../graph/schema.js";
import { type RunSummary, assertFreshGraphHasNoRunningTasks, formatSummary, resolveRunMode, runDaemon } from "../../run/daemon.js";
import { isRunLockLive } from "../../run/lock.js";
import { route, type ExploreContext, NO_EXPLORE_ENV } from "../../route/router.js";
import { formatJournalNarration, Journal, loadRoutingProfile, newRunId, type JournalEvent, type OwedFold } from "../../run/journal.js";
import { answeredByCandidate, hasUnconfiguredTestProof, isUnconfiguredProof, normalizeGateOutcome, UNCONFIGURED_PROOF_TEXT, type GateOutcomeKind } from "../../run/outcome.js";
import { GLYPHS, LIVE } from "../../brand.js";
import { cellWidth, fitCells } from "../../tui/cockpit/width.js";
import { currentOwed, outstandingText } from "./report.js";

import { assertRefsWritable } from "../../run/git.js";
import { slotRequestOf } from "../../run/slots.js";
import { setOnLiveRun } from "./run-set.js";
// ── the operator event rail (v1.99 T2) ──────────────────────────────────────────────────────────
// A run's TTY narration is an operator EVENT RAIL, not the journal dump it used to echo. The
// repetitive worker-contact / worker-status polls and the ungated phase-start rows are the bulk of
// that dump and say nothing an operator acts on, so the rail never draws them; everything that IS a
// decision, a worker result, a gate start or verdict, a repair, an escalation, a merge or a run
// lifecycle step becomes ONE compact line — semantic glyph, task/run identity, short label, clipped
// detail — measured through the cockpit width authority and coloured in the live palette.
//
// Pipe narration retains the raw journal wording and adds the proof disposition where recorded.

const onTty = (): boolean => process.stdout.isTTY === true;

/** Closed repetitive set the rail suppresses on a TTY. An ungated `phase-start` joins them below —
 *  it is a phase counter, while a phase-start CARRYING a gate is the gate start the rail draws. */
export const TTY_NOISE_EVENTS = ["worker-contact", "worker-status"] as const;

type RailTone = "pass" | "fail" | "attention" | "active" | "neutral";

/** The quiet hierarchy: one distinct glyph SHAPE per tone (colour is never the only signal), each
 *  painted in the operator live palette — no sixth colour, no glyph outside the brand vocabulary. */
const RAIL_TONES: Record<RailTone, { glyph: string; paint: (s: string) => string }> = {
  fail: { glyph: GLYPHS.fail, paint: LIVE.failure },
  attention: { glyph: GLYPHS.attention, paint: LIVE.attention },
  pass: { glyph: GLYPHS.pass, paint: LIVE.pass },
  active: { glyph: GLYPHS.pointer, paint: LIVE.running },
  neutral: { glyph: GLYPHS.neutral, paint: LIVE.chrome },
};

/** Approval-close lifecycle labels extend the established closed rail vocabulary. */
export const APPROVAL_RAIL_ROWS: Record<string, { label: string; tone: RailTone }> = {
  "end-condition-held": { label: "close held", tone: "attention" },
  "approval-window-start": { label: "approval window", tone: "attention" },
  "approval-window-expired": { label: "approval window expired", tone: "attention" },
  "tip-verify-cancelled": { label: "tip verify cancelled", tone: "attention" },
};

/** Closed retained set: the short operator label and the row's default tone. Labels are the rail's
 *  own vocabulary — a raw journal event name is what this surface exists to stop printing. A `pass`
 *  or `ok` datum on the event overrides the default tone, so one gate row can read either way.
 *
 *  MEMBERSHIP RULE — the daemon journals far more than this, and an allowlist built from whatever
 *  the tests happened to cover masks real events. An event earns a row when it changes what the run
 *  will DO next or reports an OUTCOME of it: a routing decision, a worker result, a gate start or
 *  verdict, a repair, an escalation, a merge, a run lifecycle step. Everything else — how the daemon
 *  got there (worktree setup, launch mechanics, baseline and routing lints) and every poll-time
 *  observation (contact reads, quota banners, held dead-verdicts, context samples) — stays off the
 *  rail and on the pipe, where it is byte-identical to the raw journal.
 *
 *  Applying that rule is what put `graph-rehash` and the worker-nudge family here: a rehash is the
 *  operator's audited `--graph-changed` release, journaled by the resumed run through THIS sink, and
 *  a nudge is a decision the daemon takes on the operator's behalf (it contacts the worker and arms a
 *  grace deadline that force-concludes the wait), whose answered/failed/expired rows are that
 *  decision's outcome. Neither is mechanics, and both reach this process's narrate callback. */
export const RAIL_ROWS: Record<string, { label: string; tone: RailTone }> = {
  // run lifecycle
  "run-start": { label: "started", tone: "active" },
  "run-resume": { label: "resumed", tone: "active" },
  "restore-rerouted": { label: "restore rerouted", tone: "attention" },
  "tier-escalated": { label: "tier climbed", tone: "attention" },
  "resume-restore": { label: "restored", tone: "neutral" },
  // the operator's audited --graph-changed release: the resumed run journals it through this sink
  "graph-rehash": { label: "graph rehashed", tone: "attention" },
  "lock-reclaimed": { label: "lock reclaimed", tone: "neutral" },
  // WB-1 (OBS-988): the daemon noticed its own cockpit die and what it did about it
  "watch-board-lost": { label: "board lost", tone: "attention" },
  "watch-board-reopened": { label: "board reopened", tone: "pass" },
  "watch-board-reopen-failed": { label: "board reopen failed", tone: "fail" },
  "post-merge-failed": { label: "after the merge", tone: "attention" },
  "concurrency-changed": { label: "concurrency", tone: "attention" },
  "concurrency-set-refused": { label: "concurrency kept", tone: "attention" },
  "run-end": { label: "finished", tone: "neutral" },
  "tip-verify": { label: "tip verify", tone: "pass" },
  "tip-verify-failed": { label: "tip verify", tone: "fail" },
  "tip-verify-start": { label: "tip verify", tone: "active" },
  "tip-verify-cached": { label: "tip verify", tone: "pass" },
  "exit-cause": { label: "exit cause", tone: "neutral" },
  // decisions — every routing decision the daemon makes on the operator's behalf, not just dispatch
  "task-dispatch": { label: "dispatch", tone: "active" },
  "dispatch-retry": { label: "redispatch", tone: "attention" },
  "route-deviation": { label: "reroute", tone: "attention" },
  "failover-deviation": { label: "reroute", tone: "attention" },
  "quota-failover": { label: "failover", tone: "attention" },
  "dead-channel-failover": { label: "failover", tone: "attention" },
  "provider-death-requeue": { label: "requeue", tone: "attention" },
  "channel-demotion": { label: "channel demoted", tone: "attention" },
  "channel-exclusion": { label: "channel excluded", tone: "attention" },
  "consult-verdict": { label: "consult", tone: "attention" },
  // `task-approved` joined this rail when a RUN-OWNED producer appeared (queue row 372, D-2186): a
  // graph-changed resume appends its own release of a park whose definition changed through THIS sink.
  // `tickmarkr approve` still appends from a separate CLI process the daemon only reads back, so an
  // operator's approval never reaches a narrate callback — the producer-reachability guard in
  // tests/cli/brand-surfaces pins both facts. The kept-park row is the same resume's other answer.
  "task-approved": { label: "released", tone: "attention" },
  "graph-change-park-kept": { label: "park kept", tone: "attention" },
  // the daemon ACCEPTED a trust dialog on the operator's behalf and the worker now runs with
  // whatever that dialog was granting. It is a decision, it is automatic, and it is the one the
  // operator is least likely to expect — it is on the rail for exactly the reason the rest are.
  "trust-auto-answer": { label: "trust accepted", tone: "attention" },
  // queue row 363 (D-2187 add.3): a consult reroute that found no other eligible channel
  "reroute-unavailable": { label: "reroute unavailable", tone: "attention" },
  "channel-recycle": { label: "channel recycled", tone: "attention" },
  "retry-same-banned": { label: "retry banned", tone: "attention" },
  // an identical gate failure hit the fingerprint cap: the daemon forces a consult and bans the
  // identical retry — a decision that changes the next dispatch, not an observation of this one
  "gate-fingerprint-cap": { label: "repeat capped", tone: "attention" },
  // a scope red every collateral prediction already named: the daemon parks the task WITHOUT
  // charging an attempt, which is the most consequential unchargeable decision it makes
  "scope-request": { label: "scope requested", tone: "attention" },
  "scope-authoring": { label: "authoring defect", tone: "attention" },
  "worktree-litter-cleared": { label: "litter cleared", tone: "attention" },
  "session-reset": { label: "session reset", tone: "attention" },
  "worker-mode-fallback": { label: "dispatch mode", tone: "attention" },
  "delivery-readiness-failed": { label: "delivery failed", tone: "fail" },
  // worker results
  "worker-result": { label: "worker", tone: "active" },
  // the daemon SYNTHESIZED this result from committed work because the worker claimed nothing — it
  // carries no `ok` to read, and it is never a routine worker result: it wants the operator's eye
  "worker-result-harvested": { label: "worker", tone: "attention" },
  // the nudge decision and its three outcomes: the daemon contacted a silent worker and armed a
  // grace deadline, and the answered/failed/expired row says what that contact bought
  "worker-nudge": { label: "nudged", tone: "attention" },
  "worker-nudge-answered": { label: "nudge answered", tone: "pass" },
  "worker-nudge-failed": { label: "nudge undelivered", tone: "attention" },
  "worker-nudge-expired": { label: "nudge expired", tone: "attention" },
  "worker-dead": { label: "worker dead", tone: "fail" },
  "worker-harvest": { label: "harvested", tone: "attention" },
  "work-loss": { label: "work lost", tone: "fail" },
  "task-done": { label: "done", tone: "pass" },
  "task-failed": { label: "failed", tone: "fail" },
  "task-human": { label: "parked", tone: "attention" },
  // gate starts and verdicts
  "phase-start": { label: "gate start", tone: "active" },
  "gate-result": { label: "gate", tone: "pass" },
  "baseline-wait": { label: "baseline wait", tone: "active" },
  // v2.56.0: the packages of a task that names others than the main checkout has
  "dependency-install": { label: "packages", tone: "pass" },
  // v2.57.0: the installed packages are not those that the project names
  "outdated-packages": { label: "packages", tone: "attention" },
  "suite-wait": { label: "suite wait", tone: "active" },
  "suite-wait-ceiling": { label: "suite wait ceiling", tone: "attention" },
  "worker-reaped-before-harvest": { label: "worker reaped", tone: "attention" },
  "suite-budget": { label: "suite budget", tone: "attention" },
  "gate-replayed": { label: "gate replayed", tone: "attention" },
  "gate-reused": { label: "gate reused", tone: "neutral" },
  "judge-retry": { label: "judge retry", tone: "attention" },
  "review-no-verdict": { label: "review unavailable", tone: "attention" },
  "review-pool-demotion": { label: "review seat demoted", tone: "attention" },
  "review-infra-retry": { label: "review infra retry", tone: "attention" },
  "review-retry": { label: "review retry", tone: "attention" },
  // repairs and escalations
  "repair-dispatch": { label: "repair", tone: "attention" },
  "repair-attempt": { label: "repair", tone: "attention" },
  "repair-cancelled": { label: "repair off", tone: "attention" },
  "repair-exhausted": { label: "repair spent", tone: "fail" },
  "escalation": { label: "escalated", tone: "attention" },
  "operator-page": { label: "page", tone: "attention" },
  "tip-moved": { label: "tip moved", tone: "attention" },
  // merges
  "merge": { label: "integrated", tone: "pass" },
  "merge-conflict": { label: "conflict", tone: "fail" },
};

/** Cells below which a detail is dropped rather than clipped to an unreadable stub. */
const RAIL_MIN_DETAIL_CELLS = 8;

const bucket = (value: unknown): number => (Array.isArray(value) ? value.length : 0);

/**
 * `run-end` is the LAST row the operator reads and the one they act on, and its record states none
 * of its outcome in `pass` or `ok` — the generic verdict read finds nothing and the row rendered
 * neutral over a crashed run, a red tip and a park alike. The tone is derived from what the record
 * actually says, in the order `summaryGreen` (below) and `formatSummary` already agree on:
 *
 *   a fatal crash, a failed task or a failed integration tip is a FAILURE;
 *   an incomplete run — parked, blocked or still-pending work — wants ATTENTION;
 *   so does a complete execution that owes a check, or whose owed-check fold is unknown (CG2);
 *   only a run with none of those is a pass.
 *
 * A rail that paints the terminal record by the same predicate the exit code uses can never show a
 * green tickmark over a run whose exit code is 2 — and, since the exit code is execution-based, the
 * debt clause is the one place the tone is stricter than it: exit 0 with an owed check is not green.
 * The fold is the one this row carries, reduced at its own append: live, that IS the current fold.
 */
const runEndTone = (data: Record<string, unknown>): RailTone => {
  if (data.fatal === true || bucket(data.failed) > 0 || data.tipVerify === "failed") return "fail";
  if (bucket(data.human) + bucket(data.blocked) + bucket(data.pending) > 0) return "attention";
  return recordedDebt(data) === 0 ? "pass" : "attention";
};

/** The outstanding count a run-end record's own fold carries; undefined when it carries none or an unknown one. */
const recordedDebt = (data: Record<string, unknown>): number | undefined => {
  const owed = data.owedChecks as Partial<OwedFold> | undefined;
  return owed?.known === true && Array.isArray(owed.outstanding) ? owed.outstanding.length : undefined;
};

/** A gate row's non-failure is spelled across `pass`, `skipped`, `verdict` and `infra`, and a row may
 *  state NONE of them (src/run/outcome.ts) — so the rail reads the canonical outcome rather than
 *  collapsing a decline, a held screen or a dead runner into the green a bare `pass` read gives them. */
const GATE_OUTCOME_TONES: Record<GateOutcomeKind, RailTone> = {
  passed: "pass", failed: "fail", skipped: "neutral", declined: "neutral",
  held: "attention", unavailable: "attention", infra: "attention",
};

const railTone = (event: JournalEvent, fallback: RailTone): RailTone => {
  if (event.event === "run-end") return runEndTone(event.data);
  // `gate-result` is the one event whose data IS a gate result; every other row carrying a `gate`
  // names a gate without reporting one (a start, a reuse, a retry) and keeps its declared tone.
  if (event.event === "gate-result") return GATE_OUTCOME_TONES[normalizeGateOutcome(event.data).kind];
  const verdict = event.data.pass ?? event.data.ok;
  return verdict === true ? "pass" : verdict === false ? "fail" : fallback;
};

/**
 * Task rows are their task; run rows are THEIR RUN — the run id the journal names on the event when
 * it carries one, otherwise the id of the run this sink was bound to.
 *
 * There is no generic fallback and there must not be one: `run-start`, `run-resume`, `lock-reclaimed`
 * and every tip-verification row journal no `runId` of their own, so a constant here rendered every
 * run's lifecycle rows identically and an operator reading two rails (or one journal replayed beside
 * a live run) could not tell which run they were watching. The id is threaded in from the command
 * that owns the run — `narrationSink` below, `run()` minting it and `resume` carrying its argument.
 */
const railIdentity = (event: JournalEvent, runId: string): string =>
  event.taskId ?? (typeof event.data.runId === "string" && event.data.runId !== "" ? event.data.runId : runId);

/**
 * The TTY-ONLY salient projection — a closed table, applied to every retained event alike.
 *
 * `formatJournalNarration` picks exactly ONE detail off a fixed ladder (summary, reason, error,
 * step, action, lint, branch, from…), so on most rows the datum an operator actually acts on is not
 * on the line at all: `worker-dead` states a slot and a cpu reading and renders NOTHING, `exit-cause`
 * never says the cause, `work-loss` never says how much was lost, `channel-demotion` never names the
 * channel it demoted. The pipe cannot be widened — its bytes are the raw formatter's, byte for byte
 * — so the rail projects these fields ITSELF, inside `narrationRow`, after the formatter's detail.
 *
 * A field is here when it is the fact the row exists to report and the ladder cannot reach it.
 */
const RAIL_SALIENT: readonly { key: string; render: (value: unknown) => string | undefined }[] = [
  // the conflicting paths a merge died on: `merge-conflict` journals `{conflict}` and NOTHING on the
  // ladder reaches it, so without this the operator's worst merge row reads only "conflict"
  { key: "conflict", render: (v) => (typeof v === "string" ? v : undefined) },
  // which gates a repair is being spent on (repair-attempt) or was spent on (repair-exhausted) —
  // both journal `gates: string[]` and neither states a scalar the ladder can pick up
  { key: "gates", render: (v) => (Array.isArray(v) && v.length > 0 ? `gates ${v.join(", ")}` : undefined) },
  { key: "channel", render: (v) => (typeof v === "string" ? `channel ${v}` : undefined) },
  // the pane a board was lost on or reopened in — nothing on the ladder names it
  { key: "pane", render: (v) => (typeof v === "string" ? `pane ${v}` : undefined) },
  { key: "status", render: (v) => (typeof v === "string" ? `status ${v}` : undefined) },
  { key: "cause", render: (v) => (typeof v === "string" ? `cause ${v}` : undefined) },
  { key: "silentMs", render: (v) => (typeof v === "number" ? `silent ${Math.round(v / 1000)}s` : undefined) },
  { key: "tokens", render: (v) => (typeof v === "number" ? `tokens ${v}` : undefined) },
  { key: "lost", render: (v) => (Array.isArray(v) ? `lost ${v.length}` : undefined) },
  { key: "transcript", render: (v) => (typeof v === "string" ? v : undefined) },
];

const railSalient = (data: Record<string, unknown>): string[] =>
  RAIL_SALIENT.flatMap(({ key, render }) => {
    const projected = Object.prototype.hasOwnProperty.call(data, key) ? render(data[key]) : undefined;
    return projected === undefined ? [] : [projected];
  });

/**
 * The raw formatter's OWN detail ladder — the same fields in the same order, deliberately WITHOUT its
 * trailing `.slice(0, 120)`.
 *
 * The rail used to re-read `formatJournalNarration()` and split its line apart, which meant the TTY
 * projection was cut by a UTF-16 code-unit slice BEFORE the cockpit width authority ever saw it: at a
 * terminal wide enough that the rail clips nothing, a summary of 119 ASCII characters followed by an
 * emoji arrived already halved, an unpaired surrogate on the end of the row. Only the width authority
 * may cut this text, and it cuts on grapheme clusters (`clipCells` below).
 *
 * This is one detail vocabulary stated twice, so `brand-surfaces.test.ts` pins the two against each
 * other over the whole event corpus: the pipe's bytes must equal event/taskId/THIS detail put through
 * the formatter's legacy squeeze-and-slice. A ladder that drifts fails there rather than in a tab.
 * Gate-result verdict words are the deliberate exception: the pipe is byte-frozen, while the TTY rail
 * names the normalized outcome so a held selected-test screen is not narrated as a pass.
 */
const gateResultDetail = (data: Record<string, unknown>): string | undefined => {
  if (typeof data.gate !== "string") return undefined;
  if (hasUnconfiguredTestProof(data)) return `test ${UNCONFIGURED_PROOF_TEXT}`;
  switch (normalizeGateOutcome(data).kind) {
    case "passed":
      return `${data.gate} passed`;
    case "failed":
      return `${data.gate} failed`;
    case "held":
      // The kind is already normalized; the selected-test list only chooses this surface noun.
      return Array.isArray(data.selectedTests) ? `${data.gate} selected-test screen` : `${data.gate} held`;
    default:
      return data.gate;
  }
};

const formatterDetail = ({ event, data }: JournalEvent): string | undefined => {
  const assignment = data.assignment as Record<string, unknown> | undefined;
  const direct = [data.summary, data.reason, data.error, data.step, data.action, data.lint, data.branch, data.from]
    .find((value) => typeof value === "string" || typeof value === "number");
  if (Array.isArray(data.done)) {
    return `done ${data.done.length}, failed ${Array.isArray(data.failed) ? data.failed.length : 0}`;
  }
  if (typeof data.gate === "string") {
    const gate = data.tipOnly === true ? `tip-only ${data.gate}` : data.gate;
    if (event === "tip-verify-failed") {
      return `${gate} failed${typeof data.lastMergedTask === "string" ? ` after ${data.lastMergedTask}` : ""}`;
    }
    if (event === "tip-verify") return `${gate} passed${answeredByCandidate(data)}`;
    if (event === "gate-result") return gateResultDetail(data);
    return `${data.gate}`;
  }
  if (typeof data.code === "number") return `exit ${data.code}`;
  if (typeof data.pid === "number") return `pid ${data.pid}`;
  if (typeof data.baseRef === "string") return `base ${data.baseRef.slice(0, 12)}`;
  if (direct !== undefined) return String(direct);
  return typeof assignment?.adapter === "string" && typeof assignment.model === "string"
    ? `${assignment.adapter}:${assignment.model}`
    : undefined;
};

/**
 * Event-specific projections, for retained rows that the formatter's ladder and the shared salient
 * table BOTH miss entirely.
 *
 * `RAIL_SALIENT` above is keyed by field name and so has to stay generic; these rows state their
 * one meaningful fact in fields that mean nothing on any other event (`chosen`, `diffBytes`,
 * `gatedCommit`). Without them the row is identity plus label and nothing else at any width: a
 * reroute that never says where to, a repair dispatch that never says how much diff it carried, a
 * moved tip that never names either commit, an auto-answered trust dialog that never names the
 * adapter it answered for.
 */
// The nudge family states its whole payload in `{slot, attempt}` (+ `graceMs` on the expiry) and the
// ladder reaches none of it: which attempt was nudged, and how long the grace it spent was.
const nudgeDetail = (d: Record<string, unknown>): string | undefined =>
  typeof d.attempt === "number"
    ? `attempt ${d.attempt}${typeof d.graceMs === "number" ? `, grace ${Math.round(d.graceMs / 1000)}s` : ""}`
    : undefined;

const RAIL_PROJECTION: Record<string, (data: Record<string, unknown>) => string | undefined> = {
  "worker-nudge": nudgeDetail,
  "worker-nudge-answered": nudgeDetail,
  "worker-nudge-failed": nudgeDetail,
  "worker-nudge-expired": nudgeDetail,
  "failover-deviation": (d) =>
    typeof d.chosen === "string"
      ? `to ${d.chosen}${typeof d.static === "string" ? ` over ${d.static}` : ""}`
      : undefined,
  // both rehash hashes: the ladder reaches `from` (null on an unbound journal) and never `to`
  "scope-request": (d) => Array.isArray(d.paths) ? `files[]: ${d.paths.join(", ")}` : undefined,
  // queue row 363 (D-2187 add.3): the pool that had no other eligible channel for the consult reroute
  "reroute-unavailable": (d) => (typeof d.pool === "string" ? `no other eligible channel in ${d.pool}` : undefined),
  "concurrency-changed": (d) => `to ${d.to}`,
  "graph-rehash": (d) => (typeof d.to === "string" ? `to ${d.to.slice(0, 12)}` : undefined),
  // Queue row 372 (D-2186): the resume's release names the park it ended, the stop path and what it does next
  "task-approved": (d) => {
    const engagement = d.engagement as Record<string, unknown> | undefined;
    const line = (d.park as { line?: unknown } | undefined)?.line;
    if (engagement?.cause !== "graph-changed" || typeof line !== "number" || typeof engagement.path !== "string") return undefined;
    return `released the park at journal line ${line} — ${engagement.path} — ${typeof engagement.head === "string"
      ? `re-gating its head ${engagement.head.slice(0, 12)}` : "dispatching a fresh worker"}`;
  },
  "repair-dispatch": (d) =>
    typeof d.diffBytes === "number" ? `diff ${d.diffBytes}B${d.capped === true ? ", capped" : ""}` : undefined,
  "tip-moved": (d) =>
    typeof d.gatedCommit === "string" && typeof d.branchTip === "string"
      ? `gated ${d.gatedCommit.slice(0, 12)}, tip ${d.branchTip.slice(0, 12)}`
      : undefined,
  // CG2: the terminal row names its debt — a legacy record without a fold is unknown, never zero
  "run-end": (d) => `${isUnconfiguredProof(d.testProof) ? `test ${UNCONFIGURED_PROOF_TEXT} · ` : ""}outstanding ${recordedDebt(d) ?? "unknown"}`,
  "trust-auto-answer": (d) =>
    typeof d.adapter === "string" ? `${d.adapter}${typeof d.phase === "string" ? ` ${d.phase}` : ""}` : undefined,
  // SB-1: the census the ceiling released beside, and the budget the round ran under versus the one it
  // would have had on an empty census — none of `{count, occupancyCap, conservativeCap}` is on the ladder
  "outdated-packages": (d) => `${String(d.said)}; run ${String(d.command)}`,
  "dependency-install": (d) => d.ok === true ? `${Array.isArray(d.commands) ? d.commands.join(", ") : "installed"}${d.reused === true ? ", as before" : typeof d.durationMs === "number" ? `, ${Math.round(d.durationMs / 1000)}s` : ""}`
    : typeof d.details === "string" ? d.details : undefined,
  "suite-wait": (d) => typeof d.count === "number" ? `waiting for ${d.count} command(s)` : undefined,
  "suite-wait-ceiling": (d) => typeof d.count === "number" ? `${d.count} still live after ${d.waitedMs}ms` : undefined,
  "suite-budget": (d) =>
    typeof d.count === "number" && typeof d.conservativeCap === "number" && typeof d.occupancyCap === "number"
      ? `beside ${d.count}, cap ${d.conservativeCap} not ${d.occupancyCap}`
      : undefined,
};

// The row's text: the formatter's detail first, then the salient fields that detail could not carry.
// Appending (never prefixing) keeps the operator's prose at the front of the row, so the clip a
// narrow terminal applies takes the projection and leaves the sentence.
const railDetail = (event: JournalEvent): string =>
  [formatterDetail(event) ?? "", RAIL_PROJECTION[event.event]?.(event.data) ?? "", ...railSalient(event.data)]
    .filter((part) => part !== "").join(", ");

/**
 * Journal detail is WORKER-CONTROLLED text - a summary, an error, a transcript line the worker
 * chose. `cellWidth` charges a terminal control zero cells (correctly: the terminal advances no
 * column for it), so an unsanitized cursor-forward, erase-screen or OSC string measures as FITTING
 * while it walks the cursor across the board the rail sits under, and an embedded SGR repaints the
 * quiet palette from inside a row. Every control byte - C0, DEL and C1, which is every escape and
 * every CSI/OSC introducer there is - becomes a space BEFORE the row is measured or styled, so what
 * the rail paints is exactly what it measured and the only escapes on the line are the palette's own.
 */
const railPrintable = (text: string): string =>
  text.replace(/[\u0000-\u001F\u007F-\u009F]/gu, " ").replace(/\s+/gu, " ").trim();

/** Clip to `cells` through the width authority - cluster-safe, and marked when it cut. */
const clipCells = (text: string, cells: number): string =>
  cells <= 0 ? "" : cellWidth(text) <= cells ? text : `${fitCells(text, cells - 1).trimEnd()}…`;

/**
 * One rail row, or null when the TTY rail suppresses this event. Never wider than `columns`: the
 * identity and the label are clipped SEPARATELY and the detail takes only what they leave, so a row
 * can never wrap into a second line and can never lose its meaning to a long identity.
 */
export function narrationRow(event: JournalEvent, runId: string, columns = process.stdout.columns ?? 80): string | null {
  if ((TTY_NOISE_EVENTS as readonly string[]).includes(event.event)) return null;
  const row = APPROVAL_RAIL_ROWS[event.event] ?? RAIL_ROWS[event.event];
  if (!row) return null;
  if (event.event === "phase-start" && typeof event.data.gate !== "string") return null;
  const tone = RAIL_TONES[railTone(event, row.tone)];
  const glyph = tone.paint(tone.glyph);
  const headCells = Math.max(1, columns - 2); // the glyph and its space
  // The rail's contract is identity AND a short label, so the label reserves its cells FIRST: task
  // ids are operator-authored and a legal long one used to swallow the whole head, leaving a narrow
  // terminal a row carrying an identity and no meaning. The label is short by construction and is
  // never given more than half the head; the identity is clipped separately into what remains.
  const label = clipCells(row.label, Math.floor(headCells / 2));
  const identity = clipCells(railPrintable(railIdentity(event, runId)), headCells - cellWidth(label) - 1);
  const painted = `${glyph} ${LIVE.text(identity)} ${LIVE.chrome(label)}`;
  const detail = railPrintable(railDetail(event));
  const detailCells = headCells - cellWidth(identity) - cellWidth(label) - 4; // the head's space and " — "
  return detail && detailCells >= RAIL_MIN_DETAIL_CELLS
    ? `${painted} ${LIVE.chrome(`— ${clipCells(detail, detailCells)}`)}`
    : painted;
}

/** The narration line for one event of the run named by `runId`: the raw journal formatter on a pipe
 *  (byte-identical, every event), the quiet rail on a TTY. Null means the rail suppressed it — the
 *  caller prints nothing. */
export const narrationLine = (event: JournalEvent, runId: string): string | null =>
  onTty() ? narrationRow(event, runId) : formatProofNarration(event);

/** Preserve the journal formatter's legacy rows and extend proof-bearing rows. */
export function formatProofNarration(event: JournalEvent): string {
  const line = formatJournalNarration(event);
  if (event.data.tipOnly === true && ["tip-verify", "tip-verify-failed"].includes(event.event)) {
    return `${line} — tip-only test`;
  }
  if ((event.event === "gate-result" && hasUnconfiguredTestProof(event.data))
      || (event.event === "run-end" && isUnconfiguredProof(event.data.testProof))) {
    return `${line} — ${UNCONFIGURED_PROOF_TEXT}`;
  }
  return line;
}

/**
 * The daemon's narration sink, BOUND TO THE RUN IT NARRATES: the rail on a TTY, the raw journal
 * formatter on a pipe, and nothing at all for an event the rail suppressed. EVERY command that drives
 * a daemon owes its narration to this sink - a second call site that prints `formatJournalNarration`
 * itself is a surface where the rail does not exist, and the operator meets the old unfiltered dump
 * under the newly stacked board.
 *
 * The binding is what puts a real identity on the run-scoped rows: the daemon's `narrate` callback is
 * handed one event and nothing else, and the lifecycle events carry no run id of their own, so the
 * run id can only come from the command that owns the run. Both daemon-driving commands supply it:
 * `run` below mints the id it then passes to the daemon, and `resume` (src/cli/commands/resume.ts)
 * carries the id the operator named.
 */
export const narrationSink = (runId: string) => (event: JournalEvent): void => {
  const row = narrationLine(event, runId);
  if (row !== null) console.log(row);
};

/**
 * The run's driver, BOUND to the run's narration sink.
 *
 * A driver journals events of its own that the daemon never sees: `dispatch-retry` is appended by
 * HerdrDriver from inside a pane recovery, through a Journal it opens itself (src/drivers/herdr.ts).
 * Unbound, that event lands in the file and on the pipe while the rail — the operator's only live
 * surface — stays silent about a redispatch that already happened. Both daemon-driving commands
 * wrap their driver here so neither can forget the binding.
 */
export function bindNarration<D extends ExecutorDriver>(driver: D, narrate: (event: JournalEvent) => void): D {
  driver.narrateWith?.(narrate);
  return driver;
}

/**
 * Row 417; D-2187 add.77: run and resume probe each configured provider endpoint before the first dispatch. A down
 * one prints its line on stderr now, and journals one `endpoint-down {adapter, url, reason}` row right after the
 * run's run-start / run-resume row (so a refused resume journals nothing). Routing is unchanged: the run starts.
 * Returns the narration sink to hand both the driver and the daemon.
 */
export async function endpointPreflight(
  driver: ExecutorDriver,
  narrate: (event: JournalEvent) => void,
  seam?: EndpointSeam,
): Promise<(event: JournalEvent) => void> {
  const down = await downEndpoints(seam);
  if (!down.length) return narrate;
  for (const d of down) process.stderr.write(`${d.line}\n`);
  let append: Parameters<NonNullable<ExecutorDriver["journalWith"]>>[0] | undefined;
  const inner = driver.journalWith?.bind(driver);
  // local: the driver was built by this command for this run
  driver.journalWith = (a) => { append = a; inner?.(a); };
  let journaled = false;
  return (event) => {
    narrate(event);
    if (journaled || !append || (event.event !== "run-start" && event.event !== "run-resume")) return;
    journaled = true;
    for (const { adapter, url, reason } of down) append("endpoint-down", undefined, { adapter, url, reason });
  };
}

/** Execution green: the exit-code predicate run and resume share. Users' scripts read it; debt never moves it. */
export const summaryGreen = (s: RunSummary) =>
  s.failed.length === 0 && s.human.length === 0 && s.blocked.length === 0 && s.pending.length === 0
  && s.tipVerify !== "failed";

/**
 * CG2 (v2.6.4): the last line of a run or resume, read from the CURRENT owed-check fold after the
 * daemon returns — never the run-end row's copy, which a later `verify --record` discharge leaves
 * historical. "verified" requires execution green AND outstanding empty AND known; an execution-green
 * run that owes a check, or whose debt is unknown, says so and is not green. A partial or failed run
 * adds nothing: its summary keeps its own wording and is never called complete.
 */
export function finalRail(s: RunSummary, cwd: string): string {
  if (!summaryGreen(s)) return "";
  const owed = currentOwed(Journal.open(cwd, s.runId).read(), cwd);
  if (owed.known && owed.outstanding.length === 0) {
    return `\n${s.testProof ? "" : "verified — "}execution complete, ${outstandingText(owed)}`;
  }
  const why = owed.known ? "" : ` (${owed.unknown[0]?.reason ?? "owed checks unreadable"})`;
  return `\nexecution complete; ${outstandingText(owed)}${why} — not green until outstanding is empty and known`;
}

// v1.51 T2: --quality is a pure compatibility alias for `--mode partner-led` (this run only). It
// carries no one-band floor raise of its own — and since the OBS-89 rip (v1.60) route() no longer
// reads the retired TICKMARKR_QUALITY env at all, so no downstream code can raise a floor on its
// behalf (proven in mode-sources).
const QUALITY_ALIAS_NOTICE =
  "tickmarkr: --quality is a compatibility alias for --mode partner-led (this run only) — "
  + "the v1.47 one-band floor raise is retired (deprecated); use --mode partner-led";

// Queue row 407 (D-2187 add.35): the one stderr line run writes, before it calls runDaemon, when the environment carries the
// Artificial Analysis key with a non-empty value. It names the key, never its value; a key kept only in the Keychain is not
// in the environment, so it prints nothing.
export const AA_KEY_ENV_WARNING =
  `warning: ${ARTIFICIAL_ANALYSIS_KEY_NAME} is set in the environment, so every process started from it inherits the key `
  + "and a process listing can show it; on macOS keep it in the Keychain only: "
  + `security add-generic-password -a "$USER" -s ${ARTIFICIAL_ANALYSIS_KEY_NAME} -w, then: launchctl unsetenv ${ARTIFICIAL_ANALYSIS_KEY_NAME}`;
export const aaKeyEnvWarning = (env: NodeJS.ProcessEnv = process.env): string | undefined =>
  env[ARTIFICIAL_ANALYSIS_KEY_NAME]?.trim() ? AA_KEY_ENV_WARNING : undefined;

export async function run(argv: string[], cwd = process.cwd()): Promise<{ out: string; code: number }> {
  const { values } = parseArgs({
    args: argv,
    options: {
      concurrency: { type: "string" },
      set: { type: "string" },
      driver: { type: "string" },
      "route-strict": { type: "boolean" },
      "no-explore": { type: "boolean" },
      mode: { type: "string" },
      quality: { type: "boolean" },
      supersedes: { type: "string" },
    },
  });
  if (values.set !== undefined) {
    const other = Object.keys(values).find((name) => name !== "set");
    if (other) throw new Error(`--set changes the live run and starts none, so it takes no --${other}`);
    return { out: await setOnLiveRun(values.set, cwd), code: 0 };
  }
  const concurrency = values.concurrency === undefined ? undefined : slotRequestOf(values.concurrency);
  // Keep invalid input at the argv boundary. In particular, do not cast a string into the closed
  // driver union and accidentally turn an unknown explicit choice into auto-selection.
  const driverOverride = parseDriverOverride(values.driver);
  if (values.quality && values.mode !== undefined) {
    throw new Error("--quality is a compatibility alias for --mode partner-led and cannot be combined with an explicit --mode — pass one or the other");
  }
  if (values.mode !== undefined && !(ROUTING_MODES as readonly string[]).includes(values.mode)) {
    throw new Error(`--mode must be one of ${ROUTING_MODES.join(" | ")} (got ${values.mode})`);
  }
  if (values.quality) console.warn(QUALITY_ALIAS_NOTICE);
  const keyWarning = aaKeyEnvWarning();
  if (keyWarning) process.stderr.write(`${keyWarning}\n`);
  const flagMode = (values.mode as RoutingMode | undefined) ?? (values.quality ? "partner-led" : undefined);
  const refusal = (() => {
    try {
      return readCompileRefusal(cwd);
    } catch (error) {
      throw new Error(
        `refusing to run: ${error instanceof Error ? error.message : String(error)}. `
        + "Recompile successfully with `tickmarkr compile <src>` before running.",
      );
    }
  })();
  if (refusal) {
    throw new Error(
      `refusing to run the prior graph: the last compile of ${refusal.source} was refused at ${refusal.refusedAt}:\n`
      + `${refusal.error}\n`
      + "Recompile successfully with `tickmarkr compile <src>` to clear the refusal record before running.",
    );
  }
  const graph = loadGraph(cwd);
  const activeRun = isRunLockLive(cwd);
  if (!activeRun) assertFreshGraphHasNoRunningTasks(graph);
  const diskSpec = onDiskSpecHash(cwd, graph);
  if (diskSpec && diskSpec.hash !== graph.spec.hash) {
    throw new Error(
      `refusing to run a stale graph: ${diskSpec.path} content hash ${diskSpec.hash} differs from `
      + `the graph's recorded spec hash ${graph.spec.hash}. Recompile with \`tickmarkr compile <src>\` before running.`,
    );
  }
  const { cfg, conflict, mode: resolvedMode } = resolveRunMode(cwd, { flag: flagMode, spec: graph.mode });
  if (conflict) {
    // Loud, never silent: live intent (the flag) may override compiled intent (the spec) — strict refuses.
    if (values["route-strict"]) throw new Error(`--route-strict: refusing to dispatch — ${conflict}`);
    console.warn(`tickmarkr: !! ${conflict}`);
  }
  // OBS-107 (v1.67 T5): advisory only — a stale compiled graph with prior terminal statuses and no
  // live daemon will otherwise confuse the operator. The recompile remedy is named; dispatch
  // proceeds unchanged when anything is still dispatchable. When NOTHING is (all-terminal graph),
  // runDaemon's no-op refusal (GATE-FIX-4 defect 4) turns the old zero-work "finished" into an error.
  const TERMINAL_STATUSES: TaskStatus[] = ["done", "failed", "human"];
  if (graph.tasks.some((t) => TERMINAL_STATUSES.includes(t.status)) && !activeRun) {
    console.warn(
      "tickmarkr: compiled graph carries terminal statuses from a prior run and no daemon is active — "
      + "run `tickmarkr compile <src>` to recompile; proceeding with stale graph",
    );
  }
  const noExplore = !!values["no-explore"];
  const exploreCtx: ExploreContext | undefined = noExplore ? { noExplore } : undefined;
  if (noExplore) process.env[NO_EXPLORE_ENV] = "1";
  try {
    if (values["route-strict"]) {
      const adapters = allAdapters();
      const { health, inventory } = await routingEvidence(cwd, cfg, adapters);
      const channels = admitFleet(cwd, { cfg, mode: resolvedMode }, adapters, health, inventory, graph.tasks).pools.worker;
      // no preview: the strict pre-flight routes through exactly what the daemon will use (honors the switch)
      const profile = loadRoutingProfile(cwd, cfg);
      const lints = graph.tasks.flatMap((t) => route(t, cfg, channels, profile, undefined, undefined, exploreCtx, graph.tasks).lints);
      if (lints.length) throw new Error(`--route-strict: routing lints present, refusing to dispatch:\n${lints.join("\n")}`);
    }
    await assertRefsWritable(cwd, "run");
    // Queue row 340 (D-2180): the ONE host snapshot; selection, evidence and the daemon's scope warning all read it.
    const snapshot = captureHost();
    const admission = await preflightHostDriver(cfg, driverOverride, snapshot.host, cwd);
    // The run id is minted HERE rather than inside the daemon, because the narration sink has to know
    // which run it is narrating before the first event arrives (the daemon's `narrate` callback is
    // handed an event and nothing else, and `run-start` carries no run id). `runDaemon` uses the id
    // it is given exactly as it would use the one it would otherwise mint itself.
    const runId = newRunId();
    // The whole launch snapshot and the host's one answer: nothing after this asks who the host is.
    const driver = pickDriver(cfg, driverOverride, snapshot, admission);
    const narrate = await endpointPreflight(driver, narrationSink(runId));
    const s = await runDaemon(cwd, {
      runId,
      concurrency,
      driver: bindNarration(driver, narrate),
      inheritedHcScope: snapshot.inheritedScope,
      mode: flagMode,
      supersedes: values.supersedes,
      narrate,
    });
    const out = `run ${s.runId} finished — ${snapshot.piRoam ? `Pi Roam · ${driver.id} — ` : ""}${formatSummary(s)} (merge to main is a human decision)${finalRail(s, cwd)}`;
    return { out, code: summaryGreen(s) ? 0 : 2 };
  } finally {
    if (noExplore) delete process.env[NO_EXPLORE_ENV];
  }
}
