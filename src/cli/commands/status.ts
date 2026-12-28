import { stagedCleanupAdvice } from "../../run/clean.js";
import { DISK_PAUSE } from "../../run/disk-space.js";
import { currentRuntimeStop, RUNTIME_CHANGED_EVENT } from "../../run/node-runtime.js";
import { slotNews } from "../../run/slots.js";
import { existsSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { GLYPHS, LIVE } from "../../brand.js";
import { bindHost } from "../../board/host.js";
import { lockState, readerIdentity } from "../../board/read.js";
import { DEFAULT_CONFIG, loadConfig, type TickmarkrConfig } from "../../config/config.js";
import { HerdrDriver } from "../../drivers/herdr.js";
import {
  formatOwnedName,
  parseOwnedName,
  type DecisionEvent,
  type DecisionWebhookPost,
} from "../../drivers/types.js";
import { blockedTasks, graphDefinitionHash, loadGraph, stateDirName } from "../../graph/graph.js";
import { GATE_NAMES, type GateName, type RunGraph, type Task, type TaskStatus } from "../../graph/schema.js";
import { projectActivity } from "../../run/activity.js";
import { STALE_RUNNING_RECOVERY } from "../../run/daemon.js";
import { authorsNote, doneAuthors, foldOperatorState, type RemovedTask } from "../../run/operator-state.js";
import { parkNow } from "../../run/newest-park.js";
import { projectOperatorSummary, type OperatorTaskSummary } from "../../run/operator-summary.js";
import { trackJournalRows } from "../../run/protocol.js";
import { newestPark, permittedDecisionVerbs } from "./approve.js";
import { decisionCommands } from "../../run/decision-verbs.js";
import { formatProofNarration } from "./run.js";
import { currentOwed, endToEndFirstPass, firstPassText, leadLines, leadRows, needsYouText, wallText } from "./report.js";
import { boardSummaryText, storyNext, supervisionQuiet } from "./status-story.js";
import {
  Journal,
  bindingToken,
  effectiveEvents,
  RESUME_RELEASED_EVENT,
  readJournalSnapshot,
  hasAdjacentScopeAudit,
  pendingScopeGrantLines,
  pendingScopeGrants,
  replayScopeAmendments,
  type JournalSnapshot,
  physicalLine,
  type JournalEvent,
  engagementComparable,
  isQualityFailureParkKind,
  parseRunId,
  preservedRefsByTask,
  fatalRunEndCause,
  recordedTaskFailureKind,
  runHasEnded,
  supersededByRun,
  type TaskPhase,
  type LimitSource,
  gateRoundOutcomeLines,
  restoresUpheldFeedback,
  visibleControls,
  withPhysicalLine,
} from "../../run/journal.js";
import { ADJUDICATOR_INDEPENDENCE_CAUSE } from "../../run/recheck-disposition.js";
import { poolExcludedPark } from "../../run/pool-exclusion.js";
import { isPidLive, runLockRunId, runStatusLine } from "../../run/lock.js";
import { answeredByCandidate, hasUnconfiguredTestProof, isUnconfiguredProof, normalizeGateOutcome, UNCONFIGURED_PROOF_TEXT, type GateOutcomeKind } from "../../run/outcome.js";
import { desiredPanes } from "../../run/reconcile.js";
import { normalizeStallSnapshot } from "../../run/stall.js";
import { formatSpan, wallBudget, wallBudgetFacts } from "../../run/wall-budget.js";
import { armWatchSupervision, observeNamedRun, WATCH_OWNER_ENV, readSupervision, supervisionText } from "../../run/supervision.js";
import {
  deriveRunCockpitData,
  type TaskRow,
} from "../../tui/cockpit/derive.js";
import { cellWidth, fitCells, wrapCells } from "../../tui/cockpit/width.js";
import { version } from "./version.js";
import { testCostLines } from "../../gates/test-cost.js";

// The board is a LIVE surface, so it draws through brand.ts's operator role map and never the vivid
// one-shot tokens. Semantic aliases can share a colour, but every board cell, gate mark, effort bar,
// header and footer styles through one of the five exported authorities.
const ok = LIVE.pass;
const running = LIVE.running;
const information = LIVE.information;
const fail = LIVE.failure;
const warn = LIVE.attention;
const dim = LIVE.secondaryText;
const title = LIVE.primaryText;
const legend = LIVE.secondaryText;
const rule = (columns: number): string => LIVE.chrome("─".repeat(columns));

// Two clocks, deliberately unequal. The journal frame is cheap — a single file read and a fold — so
// it redraws on a 500ms cadence and the board feels live. Scraping a worker's pane is neither cheap
// nor bounded: it crosses the herdr socket and can hang on a wedged pane, so it keeps its own 2s
// budget and runs OFF the redraw path (see scheduleWorkerScrape). A slow scrape updates liveness
// one frame late; it never delays a frame, and it never overlaps itself.
// ponytail: fixed cadences; promote to config.visibility.* only when an operator asks.
const FRAME_MS = 500;
const SCRAPE_MS = 2000;

// The binary's own version, read ONCE when status starts (see `status`), then carried into every
// frame: a board redrawing twice a second must not pay a manifest read per frame, and the version
// it names must not change under the operator mid-run. It reads through the SAME manifest reader
// `tickmarkr version` prints from — one version answer for the whole CLI — and a manifest that
// cannot be read, cannot be parsed, or names no version PROPAGATES rather than resolving to a
// placeholder: a board that cannot name its own binary is a broken installation, and the board's
// whole job is to state what is true. A rendered `vunknown` would be a claim about the binary
// nobody could check.
const readBinaryVersion = async (): Promise<string> => {
  const semver = await version();
  if (typeof semver !== "string" || semver === "") {
    throw new Error("package.json names no version — reinstall tickmarkr");
  }
  return semver;
};
// The claim leads, the guidance follows: an incomparable journal is named in three words a wrapped
// board keeps on one row, and the remedy trails it. Both surfaces state the claim; nothing derived
// from such a journal — task states, gate outcomes, tip verification — may be presented as this
// run's, so the verify claim beside it reads `unavailable` rather than the recorded verdict.
const NOT_COMPARABLE_CLAIM = "graph not comparable";
const NOT_COMPARABLE_NOTICE = `${NOT_COMPARABLE_CLAIM} — recompiled since this run; resume with \`--graph-changed\` to audit this recompile`;
const PRIOR_GRAPH_MARKER = "prior graph";

// One compact host-zone label per screen. Each event below is still converted from its own
// complete UTC instant, so the zone's historical rules — including a transition within one frame
// — stay intact rather than being rendered through this label's single sampled offset.
const localZoneLabel = (reference = new Date()): string => {
  const offset = -reference.getTimezoneOffset();
  if (offset === 0) return "UTC";
  const sign = offset < 0 ? "-" : "+";
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0");
  const minutes = Math.abs(offset) % 60;
  return minutes === 0
    ? `${sign}${hours}`
    : `${sign}${hours}:${String(minutes).padStart(2, "0")}`;
};

const localClockText = (content: string, reference = new Date()): string => {
  return content.replace(/\b([01]\d|2[0-3]):([0-5]\d):([0-5]\d)\b/gu, (_whole, h, m, s) => {
    const instant = new Date(Date.UTC(
      reference.getUTCFullYear(),
      reference.getUTCMonth(),
      reference.getUTCDate(),
      Number(h),
      Number(m),
      Number(s),
    ));
    return [instant.getHours(), instant.getMinutes(), instant.getSeconds()]
      .map((part) => String(part).padStart(2, "0"))
      .join(":");
  });
};

/** The complete journal instant behind a folded clock phrase, not a screen-wide offset sample. */
const taskClockReference = (
  events: readonly JournalEvent[],
  taskId: string,
  content: string,
  fallback: Date,
): Date => {
  const utcClock = content.match(/\b(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\b/u)?.[0];
  if (utcClock === undefined) return fallback;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.taskId !== taskId || event.ts.slice(11, 19) !== utcClock) continue;
    const instant = new Date(event.ts);
    if (Number.isFinite(instant.getTime())) return instant;
  }
  return fallback;
};

// Every attempt number a cell phrase carries is the engagement's own ladder (journal dispatch
// labels are displayed from 1). Name that ruler wherever a bare one appears, not only in the one phrase
// shipping today — a phrase added upstream must not reach the operator unruled.
const labelAttemptRuler = (text: string): string =>
  text.replace(/(?<!engagement |run )\battempt (?=\d)/gu, "engagement attempt ");

// The timer must keep the process ALIVE: an unref'd timer here let the event loop drain after the
// first frame, so a live `--watch` printed once and exited 0 (OBS-11). Never unref this.
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export type StatusOpts = {
  iterations?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  readWorkerOutput?: (taskId: string, attempt: number, runId: string) => Promise<string | undefined>;
  webhookUrl?: string;
  postWebhook?: DecisionWebhookPost;
  /** How often the live board rewrites its own `watch` beat. Fixtures choose it so a death drill can
   *  watch the record STOP inside a test's patience; unset means SUPERVISION_BEAT_MS. */
  supervisionBeatMs?: number;
};

export const GATE_KEYS = { build: "B", test: "T", lint: "L", evidence: "E", scope: "S", acceptance: "A", review: "R" } as const;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const ASCII_SPINNER = ["|", "/", "-", "\\"] as const;
const SAVE_TERMINAL_TITLE = "\x1b[22;0t";
const RESTORE_TERMINAL_TITLE = "\x1b[23;0t";
const ENTER_ALTERNATE_SCREEN = "\x1b[?1049h";
const LEAVE_ALTERNATE_SCREEN = "\x1b[?1049l";

export const STATUS_HELP = `usage: tickmarkr status [<runId>] [--watch [--events]] [--oneline] [--json]
With --json, print one validated versioned run snapshot; cannot combine with --watch.
With --watch --events, stdout is one JSON document per decision event and stderr carries keepalive lines.
Do not merge stdout and stderr (for example with 2>&1): doing so corrupts the JSON document stream.`;

const decisionEvidence = (stateDir: string, runId: string, sequence: number): string =>
  `${stateDir}/runs/${runId}/journal.jsonl#L${sequence}`;

type DecisionGateVerdict = "passed" | "failed" | "skipped" | "unknown";

const DECISION_GATE_VERDICTS: Record<GateOutcomeKind, DecisionGateVerdict> = {
  passed: "passed",
  failed: "failed",
  skipped: "skipped",
  declined: "skipped",
  held: "unknown",
  unavailable: "unknown",
  infra: "unknown",
};

// v1.79 T4: a deterministic JSONL projection over journal truth. Sequence/evidence come from the
// append-only line position, timestamps and claims come from the row, and no watcher-local clock or
// filesystem write participates. Re-reading the same bytes therefore returns the same event bytes.
export const decisionEventsFromJournal = (
  events: JournalEvent[],
  runId: string,
  stateDir = ".tickmarkr",
): DecisionEvent[] => events.flatMap<DecisionEvent>((event, index): DecisionEvent[] => {
  const sequence = physicalLine(events, index);
  const base = {
    version: 1 as const,
    sequence,
    ts: event.ts,
    runId,
    evidence: decisionEvidence(stateDir, runId, sequence),
    ...(event.taskId ? { taskId: event.taskId } : {}),
  };
  if (event.event === "phase-start" && typeof event.data.phase === "string") {
    return [{ ...base, type: "phase-change" as const, tier: "routine" as const, phase: event.data.phase }];
  }
  if (event.event === "gate-result" && typeof event.data.gate === "string") {
    const verdict = DECISION_GATE_VERDICTS[normalizeGateOutcome(event.data).kind];
    return [{
      ...base,
      type: "gate-verdict" as const,
      tier: verdict === "failed" ? "decision" as const : "routine" as const,
      gate: event.data.gate,
      verdict,
      ...(hasUnconfiguredTestProof(event.data) ? { kind: "unconfigured", reason: UNCONFIGURED_PROOF_TEXT } : {}),
    }];
  }
  if (event.event === "escalation") {
    return [{
      ...base,
      type: "escalation" as const,
      tier: "decision" as const,
      ...(typeof event.data.step === "string" ? { step: event.data.step } : {}),
      ...(typeof event.data.attempt === "number" ? { attempt: event.data.attempt } : {}),
    }];
  }
  if (event.event === "task-human" && event.taskId) {
    const decision = decisionCommands(runId, event.taskId, newestPark(events.slice(0, index + 1), event.taskId));
    const approval = decision.commands.find(({ verb }) => verb === "approve");
    return [{
      ...base,
      type: "human-decision-required" as const,
      tier: "decision" as const,
      decisionCommands: decision.commands,
      noDecision: decision.noDecision,
      ...(approval === undefined ? {} : { approvalCommand: approval.command }),
      ...(typeof event.data.kind === "string" ? { kind: event.data.kind } : {}),
      ...(typeof event.data.reason === "string" ? { reason: event.data.reason } : {}),
    }];
  }
  if ((event.event === RUNTIME_CHANGED_EVENT || event.event === DISK_PAUSE) && typeof event.data.reason === "string") {
    return [{ ...base, type: "phase-change", tier: "decision", phase: "stopped", reason: sanitizeTaskText(event.data.reason) }];
  }
  if (event.event === "run-end") {
    return [{
      ...base,
      type: "run-end" as const,
      tier: "decision" as const,
      summary: event.data,
    }];
  }
  return [];
});

const optionValue = (argv: string[], name: string): string | undefined => {
  const inline = argv.find((arg) => arg.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1) || undefined;
  const index = argv.indexOf(name);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith("-") ? value : undefined;
};

// The one positional this command takes: an explicit run id. Everything else is a flag or a flag's
// value (`--webhook <url>`), so the first bare token that is not a --webhook value is the run id.
const positionalRunId = (argv: string[]): string | undefined => {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--webhook") { i += 1; continue; }
    if (!arg.startsWith("-")) return arg;
  }
  return undefined;
};

const defaultPostWebhook: DecisionWebhookPost = (url, event) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(event),
  }).then(() => undefined);

const postWebhookFireAndForget = (
  post: DecisionWebhookPost,
  url: string,
  event: DecisionEvent,
): void => {
  try {
    void Promise.resolve(post(url, event)).catch(() => undefined);
  } catch {
    // Webhooks are observational. A synchronous bridge failure is as inert as a rejected request.
  }
};

type LivePhase = {
  taskId: string;
  phase: TaskPhase;
  startedAt: number;
  order: number;
  attempt: number;
  /** The gate the row names, read from the event's own `gate` field — never from the phase word. */
  gate?: GateName;
  limitMs?: number;
  limitSource?: LimitSource;
  /**
   * When the DAEMON last proved this worker alive, and by what evidence (`worker-contact`). A
   * headless channel prints nothing to its pane for its whole run, so pane silence is not worker
   * silence — and the daemon's own proof was journaled with no reader (OBS-538).
   */
  lastContactAt?: number;
  contactEvidence?: string;
};

type WorkerLiveness = {
  phaseStartedAt: number;
  snapshot: string;
  hasOutput: boolean;
  lastOutputAt: number;
};

// `phase` is a coarse word — the daemon writes "judge" for the acceptance gate and, for a review
// round, whatever phaseForGate() maps that gate to. The gate a row must NAME is the event's own
// `gate` field; a value that is not one of the seven declared gates is not a gate name and is
// ignored rather than printed.
const recordedGate = (value: unknown): GateName | undefined =>
  typeof value === "string" && GATE_NAMES.includes(value as GateName) ? value as GateName : undefined;

const taskPhase = (value: unknown): TaskPhase | undefined => {
  if (value === "worker" || value === "gates" || value === "judge" || value === "review" || value === "merge") return value;
  if (typeof value !== "string" || !value.startsWith("gate:")) return undefined;
  return GATE_NAMES.includes(value.slice("gate:".length) as (typeof GATE_NAMES)[number]) ? value as TaskPhase : undefined;
};

const phaseGate = (phase: TaskPhase): string | undefined => {
  if (phase === "judge") return "acceptance";
  if (phase === "review") return "review";
  return phase.startsWith("gate:") ? phase.slice("gate:".length) : undefined;
};

// Semantic siblings have independent completion rows. A round or task boundary retires both.
export const livePhases = (events: JournalEvent[]): Map<string, Map<string, LivePhase>> => {
  const live = new Map<string, Map<string, LivePhase>>();
  for (const [order, event] of events.entries()) {
    if (["run-start", "run-resume", "run-end", "superseded"].includes(event.event)) {
      live.clear();
      continue;
    }
    const { taskId, data } = event;
    if (!taskId) continue;
    const own = live.get(taskId);
    if (event.event === "phase-start") {
      const phase = taskPhase(data.phase);
      const startedAt = Date.parse(event.ts);
      if (!phase || !Number.isFinite(startedAt)) continue;
      const gate = recordedGate(data.gate);
      const key = gate ?? phaseGate(phase) ?? phase;
      const parallel = key === "acceptance" || key === "review";
      const phases = own ?? new Map<string, LivePhase>();
      for (const prior of phases.keys()) {
        if (!parallel || (prior !== "acceptance" && prior !== "review")) phases.delete(prior);
      }
      const attempt = typeof data.attempt === "number" && Number.isInteger(data.attempt) && data.attempt >= 0
        ? data.attempt : 0;
      const limitMs = typeof data.limitMs === "number" && Number.isSafeInteger(data.limitMs) && data.limitMs > 0
        ? data.limitMs : undefined;
      const limitSource = data.limitSource === "run-start" || data.limitSource === "resume"
        || data.limitSource === "baseline" || data.limitSource === "default" ? data.limitSource : undefined;
      phases.set(key, { taskId, phase, startedAt, order, attempt, gate, limitMs, limitSource });
      live.set(taskId, phases);
    } else if (own) {
      if (["task-done", "task-failed", "task-human", "task-approved", RESUME_RELEASED_EVENT, "task-dispatch", "merge"].includes(event.event)) {
        live.delete(taskId);
      } else if (event.event === "gate-result") {
        own.delete("gates");
        const gate = recordedGate(data.gate);
        if (gate) own.delete(gate);
      } else if (event.event === "worker-result") {
        own.delete("worker");
      } else if (event.event === "worker-contact") {
        const worker = own.get("worker");
        const at = Date.parse(event.ts);
        if (worker && Number.isFinite(at)) {
          worker.lastContactAt = at;
          if (typeof data.evidence === "string") worker.contactEvidence = data.evidence;
        }
      }
      if (own.size === 0) live.delete(taskId);
    }
  }
  return live;
};

const newestPhase = (phases?: ReadonlyMap<string, LivePhase>): LivePhase | undefined =>
  [...(phases?.values() ?? [])].reduce<LivePhase | undefined>((latest, phase) =>
    latest === undefined || phase.order > latest.order ? phase : latest, undefined);

export function runningGateLimits(phases?: ReadonlyMap<string, LivePhase>) {
  const limited = [];
  for (const [gate, phase] of phases ?? []) {
    if (gate !== "acceptance" && gate !== "review" && gate !== "test") continue;
    limited.push({ gate, limitMs: phase.limitMs ?? null, limitSource: phase.limitSource ?? "unknown" });
  }
  return limited;
}

// A gate the journal named is rendered by that name. Only a phase the journal left ungated falls
// back to the phase word — the word alone cannot tell an acceptance round from a review one, since
// the daemon records both under a phase of its own choosing (phaseForGate).
const phaseLabel = (phase: LivePhase | TaskPhase): string => {
  if (typeof phase !== "string") return phase.gate ? `gate ${phase.gate}` : phaseLabel(phase.phase);
  return phase.startsWith("gate:") ? `gate ${phase.slice("gate:".length)}` : phase;
};

const fmtElapsed = (ms: number): string => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60}m${seconds % 60}s`;
};

/**
 * The freshest evidence that this worker is alive, and what produced it. ONE derivation, because the
 * two readers of worker silence drifted apart the first time this was fixed: OBS-538 taught the detail
 * phrase to read the daemon's journaled `worker-contact` and left the stall ALARM (`staleWorker`)
 * clocking pane bytes alone. For the exact population OBS-538 is about — a headless channel (codex
 * `sub`, an API worker) that prints nothing to its pane all run, so `hasOutput` never becomes true —
 * the alarm then warn-painted every live row from 60s onward while line 2 of the same card read
 * "last contact 10s ago (worktree)". A card cannot contradict itself if both halves ask this.
 */
const workerActivity = (
  phase: LivePhase,
  worker?: WorkerLiveness,
): { at: number; source: "output" | "contact" | "none" } => {
  const outputAt = worker?.phaseStartedAt === phase.startedAt && worker.hasOutput ? worker.lastOutputAt : undefined;
  const contactAt = phase.lastContactAt;
  if (outputAt !== undefined && (contactAt === undefined || outputAt >= contactAt)) return { at: outputAt, source: "output" };
  if (contactAt !== undefined) return { at: contactAt, source: "contact" };
  // Nothing has been observed since the phase began: silence is the whole phase, which is what both
  // the phrase ("no output 14m51s") and the alarm's 60s threshold must measure.
  return { at: phase.startedAt, source: "none" };
};

/** How long this worker has been silent by the freshest evidence available — the alarm's clock. */
const workerSilenceMs = (phase: LivePhase, now: number, worker?: WorkerLiveness): number =>
  now - workerActivity(phase, worker).at;

/**
 * What a live worker row says about silence. Pane bytes are not more truthful than a worktree delta,
 * only different, so the row names whichever evidence is fresher AND names its source.
 */
const phaseDetail = (phase: LivePhase, now: number, worker?: WorkerLiveness): string => {
  const elapsed = fmtElapsed(now - phase.startedAt);
  if (phase.phase !== "worker") return `${phaseLabel(phase)} · ${elapsed} elapsed`;
  const head = `${phaseLabel(phase.phase)} · ${elapsed} elapsed`;
  const activity = workerActivity(phase, worker);
  const age = fmtElapsed(now - activity.at);
  if (activity.source === "output") return `${head} · last output ${age} ago`;
  if (activity.source === "contact") return `${head} · last contact ${age} ago (${phase.contactEvidence ?? "worktree"})`;
  return `${head} · no output ${age}`;
};

const attemptStartIdx = (events: JournalEvent[], taskId: string): number => {
  let idx = -1;
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.taskId === taskId && (e.event === "task-dispatch" || e.event === "escalation")) idx = i;
  }
  return idx;
};

const visual = () => process.stdout.isTTY === true && process.env.NO_COLOR === undefined;

// non-TTY machine surface only — the TTY frame draws task verdicts via statusRow
export const taskBox = (status: TaskStatus): string => {
  if (status === "done") return "[x]";
  if (status === "failed" || status === "human") return "[!]";
  return "[ ]";
};

type SurfaceTaskState = TaskStatus | NonNullable<TaskRow["state"]>;

const graphTaskStatus = (state: SurfaceTaskState | undefined, fallback: TaskStatus): TaskStatus => {
  if (state === "completed" || state === "done") return "done";
  if (state === "interrupted") return "failed";
  return state ?? fallback;
};

const surfaceStatusWord = (state: SurfaceTaskState): string => {
  if (state === "human") return "parked";
  return state;
};

const surfaceTaskBox = (state: SurfaceTaskState, merged: boolean): string => {
  if (merged) return "[x]";
  if (state === "failed" || state === "human") return "[!]";
  return "[ ]";
};

export const gateBox = (state: GateState, unicode: boolean): string => {
  if (state === UNCONFIGURED_PROOF_TEXT) state = "skip";
  if (unicode) {
    // shared glyph vocabulary: pass/fail verdicts, dash for skip, dim circle for not-yet-run
    return state === "pass" ? GLYPHS.pass : state === "fail" ? GLYPHS.fail : state === "skip" ? GLYPHS.neutral : GLYPHS.toggleInactive;
  }
  return state === "pass" ? "[x]" : state === "fail" ? "[!]" : state === "skip" ? "." : "[ ]";
};

export type GateState = "open" | "pass" | "fail" | "skip" | typeof UNCONFIGURED_PROOF_TEXT;

export const defaultGateStates = (task: Task): GateState[] =>
  GATE_NAMES.map((gate) => task.gates.includes(gate) ? "open" : "skip");

type GateSnapshot = {
  states: GateState[];
  priorGraph: boolean;
};

const GATE_OUTCOME_STATES: Partial<Record<GateOutcomeKind, "pass" | "fail" | "skip">> = {
  // The board state is a rendering vocabulary over the normalized outcome, not another field reader.
  passed: "pass",
  failed: "fail",
  skipped: "skip",
  declined: "skip",
};

const gateSnapshot = (task: Task, events: JournalEvent[], rehashAt?: number): GateSnapshot => {
  const outcomes = new Map<string, { state: GateState; eventIndex: number }>();
  const start = attemptStartIdx(events, task.id);
  if (start >= 0) {
    for (let eventIndex = start; eventIndex < events.length; eventIndex++) {
      const e = events[eventIndex]!;
      if (e.taskId === task.id && e.event === "task-done" && e.data.source === "spec") outcomes.clear(); // done by other means than these gates saw
      if (e.taskId !== task.id || e.event !== "gate-result" || typeof e.data.gate !== "string") continue;
      const state = hasUnconfiguredTestProof(e.data) ? UNCONFIGURED_PROOF_TEXT : GATE_OUTCOME_STATES[normalizeGateOutcome(e.data).kind];
      if (state) outcomes.set(e.data.gate, { state, eventIndex });
    }
  }
  return {
    states: GATE_NAMES.map((gate) => task.gates.includes(gate) ? outcomes.get(gate)?.state ?? "open" : "skip"),
    priorGraph: rehashAt !== undefined && [...outcomes.values()].some((outcome) => outcome.eventIndex < rehashAt),
  };
};

export const gateStates = (task: Task, events: JournalEvent[]): GateState[] =>
  gateSnapshot(task, events).states;

// Verdict semantics only: pass uses brand teal, failure uses amethyst, and skip/open use chrome.
const GATE_STATE_TOKEN: Record<GateState, (s: string) => string> = { pass: ok, fail, skip: dim, open: dim, [UNCONFIGURED_PROOF_TEXT]: dim };

// TTY cells are bare glyphs in fixed GATE_NAMES order — gate identity lives once in the frame
// legend, and in words on a failing row; non-TTY keeps the letter+box chips (byte-pinned surface)
export const gateChain = (states: GateState[], unicode: boolean): string =>
  GATE_NAMES.map((gate, i) => unicode
    ? GATE_STATE_TOKEN[states[i]!](gateBox(states[i]!, true))
    : `${GATE_KEYS[gate]}${gateBox(states[i]!, false)}`).join(" ");

export const failedGates = (states: GateState[]): string[] => GATE_NAMES.filter((_, i) => states[i] === "fail");

// a designed human gate parks the task BEFORE any gate result exists (daemon.ts execTask), so the
// awaited approval is named from task state alone — never from gate results. Failed gates win the
// cell when present: a post-approval park is not awaiting the designed gate. Plain text for column
// math; rendered with a dim dot + warn words. TTY-only — the non-TTY surface stays byte-pinned.
export const humanGateSuffix = (t: Task, st: TaskStatus, states: GateState[]): string =>
  st === "human" && t.humanGate && failedGates(states).length === 0 ? " · awaiting approval" : "";

// Task titles are graph-authored data. Remove terminal controls and row-breaking whitespace before
// either width measurement or rendering so zero-cell ECMA-48 bytes cannot escape the task column.
const ECMA_48_CONTROL =
  /(?:\u001B\][\s\S]*?(?:\u0007|\u001B\\)|\u009D[\s\S]*?(?:\u0007|\u009C)|\u001B[P^_X][\s\S]*?\u001B\\|[\u0090\u0098\u009E\u009F][\s\S]*?\u009C|(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]|\u001B[@-_])/gu;

export const sanitizeTaskText = (text: string): string =>
  text.replace(ECMA_48_CONTROL, "").replace(/\p{Cc}/gu, " ").replace(/\s+/gu, " ").trim();

// Each open test phase holds its newest admission note, if one has arrived.
const testRerunLines = (events: readonly JournalEvent[], daemon: DaemonLiveness): Map<string, string> => {
  const open = new Map<string, JournalEvent | null>();
  if (daemon.state === "dead") return new Map();
  for (const row of events) {
    const { event, taskId, data } = row;
    if (["run-start", "run-resume", "run-end", "exit-cause"].includes(event)) {
      open.clear();
    } else if (taskId) {
      if ((event === "gate-result" && data.gate === "test")
        || ["task-done", "task-failed", "task-human", "task-dispatch"].includes(event)) {
        open.delete(taskId);
      } else if (event === "phase-start" && (data.gate === "test" || data.phase === "gate:test") && data.admitted !== true) {
        open.set(taskId, null);
      } else if (event === "test-rerun-admitted" && open.has(taskId)) {
        open.set(taskId, row);
      }
    }
  }
  const lines = new Map<string, string>();
  for (const [taskId, note] of open) {
    if (!note) continue;
    const { disposition, nonce } = note.data;
    const reason = typeof disposition === "string" ? sanitizeTaskText(disposition) : "unknown";
    const firstJob = typeof nonce === "string" ? sanitizeTaskText(nonce) : "";
    lines.set(taskId, `    test rerun admitted: ${reason}, first job ${firstJob || "unknown"}`);
  }
  return lines;
};

export const shortGoal = (goal: string, max: number): string => {
  const clause = sanitizeTaskText(goal).split(/[,;.?!]/, 1)[0]!.trim();
  const cells = Math.max(0, Math.floor(max));
  if (cellWidth(clause) <= cells) return clause;
  if (cells <= 3) return fitCells(clause, cells).trimEnd();
  return `${fitCells(clause, cells - 3).trimEnd()}...`;
};

/** Columns the machine row always spends on the task title, however long its machinery segment runs. */
const MACHINE_TITLE_FLOOR = 24;
/** The plain print's own width when none is configured: its machine rows are laid out, and parsed whole, at it. */
const MACHINE_COLUMNS = 120;

// The approved task board derives an area from files[] rather than adding another graph field.
// Known tickmarkr domains keep their reviewed names; other repositories fall back to their first
// meaningful path segment so the shipped surface never turns a foreign project into UNMAPPED rows.
const TASK_AREA_RULES: readonly [string, readonly RegExp[]][] = [
  ["SPEC", [/^src\/(compile|graph|plan)\//u]],
  ["FLEET", [/^src\/(route|config|adapters)\//u]],
  ["RUN", [/^src\/(run|drivers|eval)\//u]],
  ["GATE", [/^src\/gates\//u]],
  ["UI", [/^src\/(cli|tui|report)\//u, /^src\/brand\.ts/u]],
  ["DOCS", [/^(docs|skills)\//u]],
  ["REPO", [/^(scripts|schema)\//u, /^\.github\//u, /^tests\/(lint|repo|helpers)\//u, /^(vitest\.config|package\.json|tsconfig)/u]],
];

const expandAreaBraces = (path: string): string[] => {
  const match = /^(.*?)\{([^}]*)\}(.*)$/u.exec(path);
  return match
    ? match[2]!.split(",").flatMap((part) => expandAreaBraces(`${match[1]}${part.trim()}${match[3]}`))
    : [path];
};

const areaForPath = (path: string): string => {
  const candidates = [path, path.replace(/^tests\//u, "src/")];
  for (const candidate of candidates) {
    for (const [name, patterns] of TASK_AREA_RULES) {
      if (patterns.some((pattern) => pattern.test(candidate))) return name;
    }
  }
  const parts = path.replace(/^[!./]+/u, "").split("/").filter((part) => part && !/[*?[\]]/u.test(part));
  const root = parts[0];
  if (!root) return "UNMAPPED";
  const domain = ["src", "app", "packages", "tests"].includes(root) && parts[1] ? parts[1]! : root;
  return domain.replace(/\.[^.]+$/u, "").toUpperCase();
};

const taskArea = (task: Task): string => {
  const paths = task.files.flatMap(expandAreaBraces);
  if (paths.length === 0) return "—";
  const primary = paths.filter((path) => !path.startsWith("tests/") && !path.startsWith("src/cli/"));
  const source = primary.length ? primary : paths;
  return [...new Set(source.map(areaForPath))].join("+");
};

/**
 * Every board line leaves through the cockpit's own wrap, measured in display cells: no drawn line
 * exceeds the board's columns, and nothing is shortened into a count to get there. Blank separators
 * stay blank — `wrapCells` always answers at least one row.
 */
const boardRows = (lines: readonly string[], columns: number): string[] =>
  lines.flatMap((line) => wrapCells(line, columns, { continuationPrefix: "  " }));

type TaskEffort = {
  taskId: string;
  dispatches: number;
  reviews: number;
  parks: number;
  total: number;
};

/**
 * A funded review round is a review that actually returned a verdict. `passed` and `failed` are the
 * only two arms of the gate vocabulary that carry one (outcome.ts:23) — every other arm states why
 * nothing ran, so counting it would bill the task for a reviewer it never spent.
 */
const REVIEW_VERDICTS = new Set<GateOutcomeKind>(["passed", "failed"]);

/**
 * Fold the panel from parsed JournalEvent rows only. In particular, a review round is every
 * gate-result whose typed gate field is `review` and whose outcome is a verdict, passed or failed.
 * `review-raw-*` artifacts are unparseable-verdict captures, not round markers, and neither raw
 * journal strings nor run-directory filenames participate in this count.
 *
 * A decline is not a round, and it is NOT readable off `data.skipped`: that field is one of four
 * encodings the shipped record already writes, and the two it misses are both live on disk — a
 * pre-R3 review decline states itself only as `{ pass: true, details: "skipped — …" }`, and a
 * canonical row states it as `outcome.kind: "declined"`. Reading the flag alone bills both as funded
 * rounds and can reorder the top four. `normalizeGateOutcome` is the ONE reader of all four
 * encodings (outcome.ts:125), so the panel asks it rather than re-deriving a fifth answer; a row it
 * cannot read stays `unavailable` and therefore uncounted, fail-closed. `replayMeasurement` is
 * orthogonal to the outcome — a resume re-observing an interrupted round reports a real verdict —
 * so it stays an explicit exclusion, the same clause journal.ts:110 uses.
 */
const foldTaskEffort = (tasks: readonly Task[], events: readonly JournalEvent[]): TaskEffort[] => {
  const order = new Map(tasks.map((task, index) => [task.id, index]));
  const effort = new Map(tasks.map((task) => [task.id, {
    taskId: task.id,
    dispatches: 0,
    reviews: 0,
    parks: 0,
    total: 0,
  }]));

  for (const event of events) {
    if (!event.taskId) continue;
    const task = effort.get(event.taskId);
    if (!task) continue;
    if (event.event === "task-dispatch") task.dispatches += 1;
    else if (event.event === "gate-result" && event.data.gate === "review"
             && event.data.replayMeasurement !== true
             && REVIEW_VERDICTS.has(normalizeGateOutcome(event.data).kind)) task.reviews += 1;
    else if (event.event === "task-human") task.parks += 1;
    task.total = task.dispatches + task.reviews + task.parks;
  }

  return [...effort.values()].sort((left, right) =>
    right.total - left.total
    || order.get(left.taskId)! - order.get(right.taskId)!
  );
};

// ONE glyph for every segment, distinction by COLOUR. This was shade-based — full block for dispatch,
// light shade for a review round, dark shade for a human park — because attention and failure share the
// ONE amethyst and shape was their only discriminator. OPERATOR 2026-08-25, with a screenshot: the rows
// rendered at DIFFERENT HEIGHTS. A row carrying the shade glyphs pulls a fallback font whose cell box is
// taller, so the whole line grows and its full blocks stretch with it — T1 (dispatch+review+park) stood
// visibly taller than T3 (dispatch only). Same display WIDTH was verified and preserved; nobody checked
// height, and the fitted-column arithmetic cannot see it.
//
// So review moves off amethyst onto `information` (cornflower) — an EXISTING token. Deliberately not a
// new amber: brand.ts calls the five live colours operator-approved and says "no token introduces a
// sixth colour", and a bar chart is not the place to spend that.
//
// The shape scheme existed so a reader WITHOUT colour could still separate a review round from a human
// park. That reader does not exist on this panel. `renderFrame` computes `const unicode = visual()`
// (`visual()` = `isTTY === true && NO_COLOR === undefined`) and, when it is false, EARLY-RETURNS the
// ASCII machine/CI surface at the `if (!unicode)` branch — which sits ABOVE the `effortPanel(...)` call
// below, so the panel is never built on that path. Measured before it was explained: a frame rendered
// with isTTY=true and NO_COLOR=1 contains no "WHERE THE EFFORT WENT" and no block glyph at all.
// (The `--watch` loop has its own `visual()` gate; that one is NOT what suppresses this panel, and the
// non-watch path reaches renderFrame unconditionally.) So the shades were paying an accessibility cost
// on a surface that cannot render colourless, and a conditional to restore them under NO_COLOR would
// have been an unreachable branch (the v1.80 injected-clock lesson: the fix for that is deletion).
//
// One glyph, three colours. Review moves off amethyst onto `information` (cornflower) — an EXISTING
// token, deliberately not a new amber: brand.ts calls the five live colours operator-approved and says
// "no token introduces a sixth colour". Every row now draws the same block, which is what makes the
// rows equal height.
const EFFORT_GLYPH = { dispatch: "\u2588", review: "\u2588", park: "\u2588" } as const;

/**
 * Prototype panel, fitted by the cockpit's display-cell authority before board-wide wrapping.
 *
 * `undefined` events mean this run's journal describes a DIFFERENT graph, so it funds no claim here.
 * Folding it — or folding an empty array in its place — would state zero dispatches, reviews and
 * parks for a run that recorded all three, which is unavailable evidence dressed as an answer. Same
 * clause the verify claim uses (`verify unavailable`): no claim beats a false zero.
 */
const effortPanel = (
  tasks: readonly Task[],
  events: readonly JournalEvent[] | undefined,
  columns: number,
): string[] => {
  if (!events) {
    return [
      `  ${ok("▌")} ${title("WHERE THE EFFORT WENT")}`,
      legend(`   dispatch · review · park counts unavailable — ${NOT_COMPARABLE_CLAIM}`),
    ];
  }
  const top = foldTaskEffort(tasks, events).slice(0, 4);
  const maxTotal = Math.max(1, ...top.map((task) => task.total));
  const idColumns = Math.max(2, Math.min(16, Math.max(...top.map((task) => cellWidth(task.taskId)))));
  const rows = top.map((task) => {
    const counts = `${task.dispatches} dispatch · ${task.reviews} review · ${task.parks} park`;
    const prefix = `    ${fitCells(task.taskId, idColumns)} `;
    const barColumns = Math.min(46, Math.max(3,
      columns - cellWidth(prefix) - 2 - cellWidth(counts),
    ));
    const dispatchEnd = Math.round((task.dispatches / maxTotal) * barColumns);
    const reviewEnd = Math.round(((task.dispatches + task.reviews) / maxTotal) * barColumns);
    const parkEnd = Math.round((task.total / maxTotal) * barColumns);
    const stack = ok(EFFORT_GLYPH.dispatch.repeat(dispatchEnd))
      + information(EFFORT_GLYPH.review.repeat(Math.max(0, reviewEnd - dispatchEnd)))
      + fail(EFFORT_GLYPH.park.repeat(Math.max(0, parkEnd - reviewEnd)));
    return `${prefix}${fitCells(stack, barColumns)}  ${counts}`;
  });

  return [
    `  ${ok("▌")} ${title("WHERE THE EFFORT WENT")}`,
    legend(`   dispatches · review rounds · human parks · top ${top.length} of ${tasks.length} tasks`),
    "",
    ...rows,
    "",
    `   ${ok(EFFORT_GLYPH.dispatch)} ${dim("dispatch")}  ${information(EFFORT_GLYPH.review)} ${dim("review round")}  ${fail(EFFORT_GLYPH.park)} ${dim("human park")}`,
  ];
};

// VIS-11 (v1.13): a liveness header for renderFrame — last journal event age + whether the recorded
// daemon pid is still alive. Honest about unknowns: a pre-v1.13 journal with no pid renders "unknown",
// never fabricated (garbage pid data fails toward unknown too). kill(pid,0) is a signal probe, not a
// write — VIS-07 purity holds (status stays a pure reader; the snapshot-purity test is the fence).
// The lock.ts:52-53 idiom: ESRCH ⇒ dead, EPERM/success ⇒ alive.
const fmtAge = (ms: number): string => {
  if (ms < 90_000) return `${Math.floor(ms / 1000)}s`;
  if (ms < 5_400_000) return `${Math.floor(ms / 60_000)}m`;
  return `${Math.floor(ms / 3_600_000)}h`;
};

// last valid recording wins: scan from the newest event for the most recent run-start/run-resume
// carrying a positive-integer pid. Anything else (absent, non-integer, ≤0) ⇒ undefined ⇒ unknown.
const daemonStart = (events: JournalEvent[]): (JournalEvent & { data: { pid: number } }) | undefined => {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.event === "run-start" || e.event === "run-resume") {
      if (!Number.isInteger(e.data.pid) || (e.data.pid as number) <= 0) return undefined;
      return e as JournalEvent & { data: { pid: number } };
    }
  }
  return undefined;
};

// One pid-scoped reading per frame. The journal can prove an owner alive, prove it dead, or carry
// no probeable identity at all; only ESRCH (reported by lock.ts's shared predicate as false) is proof
// of death. Keeping that third state explicit is what lets pre-identity journals retain their phase
// markers without claiming that an unknown daemon is alive. A pid means something only on the host that
// issued it, so the board's host decision comes first: a run from another host, or one whose identity is
// missing or unverifiable, is unknown and its pid is never probed (STATUS-PID-NO-HOST-CHECK).
type DaemonLiveness =
  | { state: "alive"; pid: number }
  | { state: "dead"; pid: number }
  | { state: "unknown"; pid?: number; host?: { relation: "foreign" | "unknown"; name?: string } };

const heldByOther = (lock: ReturnType<typeof lockState>, runId: string): boolean =>
  lock.state === "present" && typeof lock.data.runId === "string" && lock.data.runId !== runId;

export const daemonLiveness = (events: JournalEvent[], cwd?: string, runId?: string): DaemonLiveness => {
  if (supersededByRun(events)) return { state: "unknown" };
  const start = daemonStart(events);
  if (start === undefined) return { state: "unknown" };
  const { pid } = start.data;
  if (currentRuntimeStop(events)) return { state: "dead", pid };
  const reader = readerIdentity();
  const held = cwd && runId ? lockState(join(cwd, stateDirName(cwd))) : { state: "absent" } as const;
  // A lock another run holds says nothing about this one. Its journal still names its own daemon.
  const lock = runId && heldByOther(held, runId) ? { state: "absent" } as const : held;
  const owner = bindHost(lock, { ...start, _line: 0 }, runId ?? String(start.data.runId ?? ""), reader);
  if (owner.relation !== "local") {
    // A reader with no identity of its own cannot tell another machine from this one before it lost its identity file.
    const relation = reader.state === "identified" ? owner.relation : "unknown";
    return { state: "unknown", pid, host: { relation, ...(owner.name ? { name: owner.name } : {}) } };
  }
  return { state: isPidLive(pid) ? "alive" : "dead", pid };
};

/** The synced successor start can precede (or outlive) the reverse row.
 * A prior run-end closes the engagement, but it does not prevent replacement. */
export function observedSuccessor(cwd: string, runId: string, events: readonly JournalEvent[],
  alive: boolean, misses?: Map<string, string>): string | undefined {
  // A reused pid can read alive for a dead daemon. Only this run's own lock beside it saves the scan.
  const running = () => { const lock = lockState(join(cwd, stateDirName(cwd))); return lock.state === "present" && lock.data.runId === runId; };
  return supersededByRun(events) ?? ((!alive || runHasEnded(events) || !running()) && events.some(row => row.event === "run-start")
    ? Journal.open(cwd, runId).successorFromStarts(misses, true)?.runId : undefined);
}

/** Where an unprobed daemon runs, for a person; undefined when its host is this one or was never recorded. */
export const foreignHostText = (daemon: DaemonLiveness): string | undefined =>
  daemon.state === "unknown" && daemon.host?.relation === "foreign"
    ? `on another host${daemon.host.name ? ` (${visibleControls(daemon.host.name)})` : ""}` : undefined;

const terminalFailureCause = (events: JournalEvent[]): string | undefined => {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.event !== "run-end" || typeof e.data.error !== "string") continue;
    // the recorded error is data: its terminal controls print escaped, never executed (the journal keeps them)
    const phase = typeof e.data.phase === "string" && visibleControls(e.data.phase)
      ? `${visibleControls(e.data.phase)} failed`
      : "run failed";
    return `${phase}: ${visibleControls(e.data.error)}`;
  }
  return undefined;
};

type TipVerifyPhase = {
  state: "failed" | "re-verifying" | "pending";
  gates: string[];
  fingerprints?: number;
  attempt?: number;
};

type TipFailureEvidence = Pick<TipVerifyPhase, "gates" | "fingerprints">;

const tipFailureEvidence = (events: JournalEvent[], start: number, end: number): TipFailureEvidence => {
  const gates = new Set<string>();
  let fingerprints = 0;
  let hasFingerprintCount = false;
  for (let i = start; i <= end; i++) {
    const event = events[i]!;
    if (event.event !== "tip-verify-failed") continue;
    if (typeof event.data.gate === "string" && event.data.gate.trim()) {
      gates.add(event.data.tipOnly === true ? "tip-only test" : event.data.gate.trim());
    }
    if (Array.isArray(event.data.fingerprints)) {
      fingerprints += event.data.fingerprints.length;
      hasFingerprintCount = true;
    }
  }
  return { gates: [...gates], ...(hasFingerprintCount ? { fingerprints } : {}) };
};

const priorLifecycleIndex = (events: JournalEvent[], end: number): number => {
  for (let i = end; i >= 0; i--) {
    if (events[i]!.event === "run-start" || events[i]!.event === "run-resume") return i;
  }
  return 0;
};

// OBS-146: tip verification is a run phase, folded exclusively from append-only journal facts.
// A completed run-end owns passed/failed; a later resume keeps the prior failure visible while
// recording a re-verification attempt; an active run becomes pending only after a recorded merge
// and recorded non-empty command set make a tip verification applicable. Unknown evidence stays
// unknown rather than borrowing optimistic state from graph.json.
const tipVerifyPhase = (events: JournalEvent[]): TipVerifyPhase | undefined => {
  if (currentRuntimeStop(events)) return undefined;
  let lastRunEnd = -1;
  let lastLifecycle = -1;
  let attempts = 0;
  let hasCommands = false;
  let hasMerge = false;
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    if (event.event === "run-start" || event.event === "run-resume") {
      lastLifecycle = i;
      attempts++;
      if (event.event === "run-start" && typeof event.data.commands === "object" && event.data.commands !== null
        && !Array.isArray(event.data.commands) && Object.keys(event.data.commands).length > 0) {
        hasCommands = true;
      }
    } else if (event.event === "run-end") {
      lastRunEnd = i;
    } else if (event.event === "merge") {
      hasMerge = true;
    }
  }

  if (lastRunEnd >= 0 && events[lastRunEnd]!.data.tipVerify === "failed") {
    const failureStart = priorLifecycleIndex(events, lastRunEnd);
    const priorFailure = tipFailureEvidence(events, failureStart, lastRunEnd);
    if (lastLifecycle > lastRunEnd) {
      const currentFailure = tipFailureEvidence(events, lastLifecycle, events.length - 1);
      if (currentFailure.gates.length > 0 || currentFailure.fingerprints !== undefined) {
        return { state: "failed", ...currentFailure };
      }
      return { state: "re-verifying", ...priorFailure, attempt: Math.max(2, attempts) };
    }
    return { state: "failed", ...priorFailure };
  }

  if (lastLifecycle > lastRunEnd) {
    const currentFailure = tipFailureEvidence(events, lastLifecycle, events.length - 1);
    if (currentFailure.gates.length > 0 || currentFailure.fingerprints !== undefined) {
      return { state: "failed", ...currentFailure };
    }
    if (hasCommands && hasMerge) return { state: "pending", gates: [] };
  }
  return undefined;
};

const tipVerifyText = (phase: TipVerifyPhase): string => {
  if (phase.state === "pending") return "verify pending";
  const gates = phase.gates.length ? phase.gates.join(", ") : "gate unknown";
  const failed = `verify FAILED (${gates})`;
  const reverify = phase.state === "re-verifying" ? ` → re-verifying (run attempt ${phase.attempt})` : "";
  const fingerprints = phase.fingerprints === undefined
    ? ""
    : ` · ${phase.fingerprints} fingerprint${phase.fingerprints === 1 ? "" : "s"}`;
  return `${failed}${reverify}${fingerprints}`;
};

// The only tip-verification verdicts a run-end can RECORD. Anything else in that field — absent, a
// value carrying a newline or terminal controls, a word from some other vocabulary — records no
// verdict, and the surfaces say so instead of echoing it or counting `tip-verify` events to guess
// (an operator-local reimplementation counted them and scored two failed runs as verified).
const RECORDED_VERIFY = new Set(["passed", "failed"]);

type VerifyWord = "passed" | "failed" | "unrecorded" | "unavailable";

const recordedVerify = (events: JournalEvent[]): VerifyWord => {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.event !== "run-end") continue;
    const recorded = event.data.tipVerify;
    return typeof recorded === "string" && RECORDED_VERIFY.has(recorded)
      ? recorded as VerifyWord
      : "unrecorded";
  }
  return "unrecorded"; // no run-end: this run's record names no verdict yet
};

/**
 * What the board may CLAIM about tip verification, in one place for both surfaces.
 *
 * An incomparable journal yields no claim about this graph at all, so it reads `unavailable` rather
 * than the recorded verdict. A live phase (failed, re-verifying, pending) keeps its own richer
 * phrase. Otherwise the run-end field is READ: `passed` is stated positively — silence used to be
 * the only sign of a passed tip, which reads identically to a surface that simply hides it — and a
 * record that ends without naming a verdict is `unrecorded`. A run still in flight claims nothing.
 */
const verifyClaim = (
  events: JournalEvent[],
  comparable: boolean,
  tipPhase: TipVerifyPhase | undefined,
): string | undefined => {
  if (!comparable) return "verify unavailable";
  const end = runHasEnded(events) ? [...events].reverse().find(row => row.event === "run-end") : undefined;
  const raw = end?.data.tipProof;
  const proof = raw && typeof raw === "object" ? raw as { gates?: Array<{ tipOnly?: true }>; tipOnlyTestFailed?: unknown } : undefined;
  const verdict = end ? recordedVerify(events) : undefined;
  const tip = tipPhase ? tipVerifyText(tipPhase) : verdict === "passed" && Array.isArray(proof?.gates)
    && proof.gates.some(g => g?.tipOnly === true) ? "tip-only test passed"
    : verdict === "failed" && proof?.tipOnlyTestFailed === true ? "tip-only test failed"
    : verdict ? `verify ${verdict}${verdict === "passed" ? answeredByCandidate(proof) : ""}` : undefined;
  if (!isUnconfiguredProof(end?.data.testProof)) return tip;
  if (verdict === "unrecorded" && !tipPhase) return `test ${UNCONFIGURED_PROOF_TEXT}`;
  return `test ${UNCONFIGURED_PROOF_TEXT}${tip ? ` · ${tip}` : ""}`;
};

/**
 * Where an operator can still look, per task — folded from the daemon's OWN pane authority
 * (`desiredPanes`, the reconcile fold that decides which owned panes should exist right now) and
 * the visibility setting that governs when a worker pane closes. A locator built from dispatch
 * history alone survives the events that retire a pane — `task-done` closes a merged task's worker
 * pane, `run-end` retires every pane of the run — and sends the operator to a pane that is gone.
 *
 * Under `keepPanes: "attempt"` the daemon closes a worker pane as soon as it harvests that attempt,
 * before the gates run and before `worker-result` is journaled (daemon.ts), so a harvested attempt
 * has no pane left however desirable the fold finds it.
 */
const workerPaneLocators = (
  events: JournalEvent[],
  runId: string,
  keepPanes: TickmarkrConfig["visibility"]["keepPanes"],
): Map<string, string> => {
  const locators = new Map<string, string>();
  for (const name of desiredPanes(events, runId)) {
    const owned = parseOwnedName(name);
    if (owned?.role === "worker") locators.set(owned.taskId, name);
  }
  if (keepPanes !== "attempt") return locators;
  const harvested = new Set<string>();
  for (const event of events) {
    if (!event.taskId) continue;
    if (event.event === "task-dispatch") harvested.delete(event.taskId);
    else if (event.event === "worker-result") harvested.add(event.taskId);
  }
  for (const taskId of harvested) locators.delete(taskId);
  return locators;
};

// status is a reader of the repo it reports on: the same resolved config every other command loads.
// A config that will not load is not a reason to fail a frame — the shipped default keeps the fold.
const keepPanesSetting = (cwd: string): TickmarkrConfig["visibility"]["keepPanes"] => {
  try {
    return loadConfig(cwd).visibility.keepPanes;
  } catch {
    return DEFAULT_CONFIG.visibility.keepPanes;
  }
};

const newestNonBeat = (events: JournalEvent[]): JournalEvent | undefined => {
  for (let i = events.length - 1; i >= 0; i--) {
    const row = events[i]!;
    if (row.event !== "daemon-beat" && row.event !== "run-beat") return row;
  }
};

const liveness = (events: JournalEvent[], daemon: DaemonLiveness, now: number): string => {
  const last = newestNonBeat(events);
  if (!last) return "last event unknown · daemon pid unknown";
  const age = fmtAge(now - Date.parse(last.ts));
  const stopped = currentRuntimeStop(events);
  const cause = stopped ? undefined : terminalFailureCause(events);
  if (daemon.state === "unknown") {
    // The journal's own run-end proves a finish on any host; nothing else about an unprobed pid is claimed.
    const about = daemon.pid === undefined ? "unknown" : runHasEnded(events) ? `${daemon.pid} finished`
      : `${daemon.pid} ${foreignHostText(daemon) ?? "unverified"}, liveness unknown`;
    return `last event ${age} ago · daemon pid ${about}${cause ? ` · ${cause}` : ""}`;
  }
  // a dead pid after run-end is a clean exit, not a crash — "dead" is only alarming (red) while
  // the run is still incomplete (operator's crash indicator)
  const ended = runHasEnded(events); // a resume reopens the run: its crash is not the earlier finish
  const state = stopped ? "stopped" : daemon.state === "alive" ? "alive" : ended ? "finished" : "dead";
  return `last event ${age} ago · daemon pid ${daemon.pid} ${state}${cause ? ` · ${cause}` : ""}`;
};

type RenderedFrame = {
  content: string;
  hotPhase?: LivePhase;
  runId?: string;
  workerPhases: LivePhase[];
  /** The journal rows this frame was folded from, so a caller adds facts from the same bytes. */
  events: JournalEvent[];
};

type StatusEngagement = {
  comparable: boolean;
  rehashAt?: number;
};

// OBS-978: the one comparator resume, plan and the operator fold read decides the join — it already
// audits the rehash chain. When it binds and the journal holds a graph-rehash, the newest row is the
// audit that bound the loaded graph; rehashAt marks the facts recorded against a prior graph.
const statusEngagement = (events: JournalEvent[], loadedHash: string): StatusEngagement => {
  if (!engagementComparable(events, loadedHash).comparable) return { comparable: false };
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.event === "graph-rehash") return { comparable: true, rehashAt: i };
  }
  return { comparable: true };
};

type RunRecord = {
  runId: string;
  raw: string;
  classifiedRaw?: string;
  unreadableLines?: number[];
  pendingLine?: number;
  projectedGraph?: RunGraph;
  events: JournalEvent[];
  comparable: boolean;
  rehashAt?: number;
};

// runLockOwner is the single lock payload/liveness reader. Its current path helper also initializes
// .tickmarkr metadata; an engine-written lock necessarily passed through that initializer already, so
// status avoids invoking it in stripped reader-purity fixtures where no engine lock can exist.
const canReadRunLockOwner = (cwd: string): boolean =>
  existsSync(join(cwd, stateDirName(cwd), ".gitignore"));

const selectedStatusRun = (cwd: string, namedRunId?: string) => {
  const explicit = namedRunId === undefined ? undefined : parseRunId(namedRunId);
  const locked = explicit === undefined && canReadRunLockOwner(cwd) ? runLockRunId(cwd) : undefined;
  return { runId: explicit ?? locked ?? Journal.latestRunId(cwd, { withJournal: true }), locked };
};

const readStatusJournal = (cwd: string, runId: string, allowMissingJournal: boolean) => {
  const dir = join(cwd, stateDirName(cwd), "runs", runId);
  try {
    return readJournalSnapshot(join(dir, "journal.jsonl"), allowMissingJournal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`no journal for ${runId} at ${dir}`);
    throw error;
  }
};

/**
 * ONE journal read per answer, and every claim about the run folded from THOSE bytes — the board's
 * task rows, activity, phases, gates, liveness and tip verification, and the compact one-line form
 * alike. A second read is what lets two snapshots be presented as one state: a line the daemon
 * appends between them pairs a task count from one instant with a verdict from another.
 *
 * An explicit <runId> is a resolution, not a hint: it refuses an id without a readable journal, so
 * status fails loudly naming that id instead of rendering any other run. The implicit form first
 * asks the repository lock accessor which run is live, then falls back to the newest journalled run;
 * a lock-selected run may still be in the directory-before-first-journal window, which renders as an
 * empty snapshot for that run rather than borrowing the previous run's journal.
 */
export const readRunRecord = (cwd: string, graph: RunGraph, namedRunId?: string): RunRecord | undefined => {
  const { runId, locked } = selectedStatusRun(cwd, namedRunId);
  if (!runId) return undefined;
  return statusRecord(runId, graph, readStatusJournal(cwd, runId, locked === runId));
};

export function statusRecord(runId: string, graph: RunGraph,
  { raw, classifiedRaw, events, unreadableLines, pendingLine }: Pick<JournalSnapshot, "raw" | "classifiedRaw" | "events" | "unreadableLines" | "pendingLine">,
): RunRecord {
  let engagement = statusEngagement(events, graphDefinitionHash(graph));
  let projectedGraph: RunGraph | undefined;
  if (!engagement.comparable && (events.some((row) => row.event === "graph-rehash" && row.data.admissionLine !== undefined)
    || effectiveEvents(events).some((row) => row.event === "task-approved" && hasAdjacentScopeAudit(events, row)))) {
    try {
      const projected = replayScopeAmendments(graph, events);
      const comparison = statusEngagement(events, graphDefinitionHash(projected));
      if (comparison.comparable) {
        engagement = comparison;
        projectedGraph = projected;
      }
    } catch { /* The loaded graph still owns an unauditable definition. */ }
  }
  return { runId, raw, classifiedRaw, unreadableLines, pendingLine, events, projectedGraph, ...engagement };
}

/**
 * The cockpit fold over those same bytes — the journal-backed task authority both forms read.
 *
 * The daemon creates journal.jsonl with lock-reclaimed before run-start, and a reader may also
 * catch an empty or torn first write. Those snapshots own no task fold yet; once run-start exists,
 * however, a fold failure is unexpected and must surface instead of becoming a false empty run.
 */
const recordTaskRows = (record: RunRecord, graph: RunGraph, isDaemonAlive?: (pid: number) => boolean): Map<string, TaskRow> =>
  record.comparable && record.events.some((event) => event.event === "run-start")
    ? new Map(deriveRunCockpitData(
      { fileName: `${record.runId}.journal.jsonl`, raw: record.classifiedRaw ?? record.raw },
      "status",
      { graph, isDaemonAlive },
    ).taskRows.map((row) => [row.taskId, row]))
    : new Map();

/** Adapt the single journal snapshot to the shared, evidence-only projections. */
export const recordProjection = (record: RunRecord | undefined, graph: RunGraph, isDaemonAlive?: (pid: number) => boolean,
  supersededBy = record && supersededByRun(record.events)) => {
  const rows = record ? recordTaskRows(record, graph, isDaemonAlive) : new Map<string, TaskRow>();
  const events = record?.comparable ? record.events : [];
  // OBS-1178: a refused or unsound decision released nothing, so the activity fold never reads it.
  const activity = projectActivity(record?.runId ?? "", trackJournalRows(record?.runId ?? "",
    effectiveEvents(events).map((raw, sourceIndex) => ({ raw, sourceIndex }))), graph.tasks);
  const pendingGrants = new Set(pendingScopeGrants(events).map((row) => row.taskId));
  const tasks = graph.tasks.map(task => {
    const row = rows.get(task.id);
    const evidence = events.filter(event => event.taskId === task.id);
    const last = evidence.at(-1);
    const recorded = activity.get(task.id)!;
    let phase: string | undefined = last ? recorded.state : undefined;
    // A completed battery is evidence of readiness, never evidence that merge started.
    const gates = gateSnapshot(task, events, record?.rehashAt);
    const boundary = events.reduce((index, event, at) =>
      ["run-start", "run-resume", "run-end"].includes(event.event)
        || (event.taskId === task.id && (event.event === "task-dispatch"
          || (event.event === "phase-start" && event.data.phase === "gates"))) ? at : index, -1);
    // Read the latest outcome, including non-verdicts. The gate rail retains earlier
    // verdicts while a screen or infrastructure retry is pending; that historical
    // pass must not make the current battery look ready to merge.
    const currentResults = new Map(events.slice(boundary + 1).filter(event =>
      event.taskId === task.id && event.event === "gate-result")
      .map(event => [event.data.gate, normalizeGateOutcome(event.data).kind]));
    if (recorded.state === "unconfirmed" && task.gates.length > 0 && !gates.priorGraph
        && task.gates.every(gate => currentResults.get(gate) === "passed")) {
      phase = "awaiting merge phase";
    }
    const responsibility = [...evidence].reverse().find(event =>
      typeof event.data.role === "string" || typeof event.data.agent === "string");
    return {
      id: task.id, deps: task.deps, status: row?.state ?? task.status,
      phase: pendingGrants.has(task.id) ? "pending scope grant" : phase, lastEvidenceAt: last?.ts,
      responsible: responsibility ? {
        role: typeof responsibility.data.role === "string" ? responsibility.data.role : undefined,
        agent: typeof responsibility.data.agent === "string" ? responsibility.data.agent : undefined,
      } : undefined,
    };
  });
  const decisions = supersededBy ? [] : tasks.flatMap((task, index) => {
    const newest = task.status === "human" ? newestPark(events, task.id) : undefined;
    const park = newest && parkNow(newest, graph.tasks[index]!);
    return park ? [{ taskId: task.id, park, verbs: permittedDecisionVerbs(park), ...decisionCommands(record!.runId, task.id, park) }] : [];
  });
  const summaries = new Map<string, OperatorTaskSummary>();
  for (const task of projectOperatorSummary(tasks, decisions)) {
    summaries.set(task.taskId, supersededBy ? { ...task, phase: "superseded", blocker: null } : task);
  }
  return { rows, activity, summaries };
};

export const OWNERLESS_RUNNING = "ownerless running";

export function ownerlessRunningTasks(graph: RunGraph, record: RunRecord | undefined, daemon: DaemonLiveness,
  activity: ReturnType<typeof projectActivity>): Set<string> {
  const running = graph.tasks.filter(task => task.status === "running");
  if (!running.length) return new Set();
  const events = record?.comparable ? effectiveEvents(record.events) : [];
  const boundary = events.reduce((index, event, at) =>
    ["run-start", "run-resume", "run-end", "superseded"].includes(event.event) ? at : index, -1);
  const engagement = events[boundary]?.event;
  const open = daemon.state !== "dead" && (engagement === "run-start" || engagement === "run-resume");
  if (!open) return new Set(running.map(task => task.id));
  const currentEvents = events.slice(boundary + 1).filter(event =>
    typeof event.data.runId !== "string" || event.data.runId === record?.runId);
  // A resume replays interrupted tasks as pending in memory; the graph on disk keeps their old running flag until
  // the first dispatch writes it. Until then the flag is the last engagement's, and this daemon owns the task.
  if (daemon.state === "alive" && engagement === "run-resume" && !currentEvents.some(event => event.event === "task-dispatch")) return new Set();
  const phases = livePhases(currentEvents);
  const dispatched = new Set(currentEvents.filter(event => event.event === "task-dispatch").map(event => event.taskId));
  return new Set(running.filter(task => {
    const phase = newestPhase(phases.get(task.id));
    const current = activity.get(task.id);
    const state = current?.state;
    // The daemon owns the dispatch throughout worktree creation and setup, before a worker exists.
    const preparing = state === "preparing" && dispatched.has(task.id);
    const owned = preparing || state === "implementing" || state === "returned-for-verification"
      || state === "validating" || state === "reviewing" || state === "merging" || current?.build.state === "started";
    return !owned && (phase === undefined || phase.phase === "worker");
  }).map(task => task.id));
}

const runningAnomaly = (ids: ReadonlySet<string>): string[] => ids.size
  ? [`anomaly — ${OWNERLESS_RUNNING} tasks ${[...ids].join(", ")}. ${STALE_RUNNING_RECOVERY}`]
  : [];

export const DegradedCaptureSchema = z.strictObject({
  at: z.iso.datetime({ offset: true }),
  command: z.string(),
  durationMs: z.number().nonnegative(),
  referenceMs: z.number().positive().nullable(),
  rerunFiles: z.number().int().nonnegative(),
  droppedFiles: z.number().int().nonnegative(),
  firstPassStrandedFiles: z.number().int().nonnegative().nullable(),
});

const isDegradedCaptureRow = (row: JournalEvent) => row.event === "baseline-warning" && row.data?.kind === "degraded-capture";

const readDegradedCapture = ({ ts, data }: JournalEvent) => DegradedCaptureSchema.safeParse({
  at: ts,
  command: Array.isArray(data.commands) ? data.commands[0] : undefined,
  durationMs: data.durationMs,
  referenceMs: data.referenceMs,
  rerunFiles: data.rerunFiles,
  droppedFiles: data.droppedFiles,
  firstPassStrandedFiles: data.firstPassStrandedFiles,
});

/** Row 581: compare the loaded definition first, then give every status renderer the same remaining work.
 * The operator fold keeps the original lifecycle and run-end evidence for the JSON verdict. */
export const statusRunInputs = (graph: RunGraph, record: RunRecord, source = "journal.jsonl") => {
  graph = record.projectedGraph ?? graph;
  const malformedWarnings = new Set<number>();
  const operator = foldOperatorState(effectiveEvents(record.events).flatMap((event, index, events) => {
    const line = physicalLine(events, index);
    // A bad timestamp can also reach the run clock or task evidence before rendering the warning.
    if (isDegradedCaptureRow(event) && !readDegradedCapture(event).success) {
      malformedWarnings.add(line);
      return [];
    }
    return [{ event, source, line, id: `${source}#L${line}` }];
  }));
  const removed = operator.removedTasks;
  if (removed.length === 0 && malformedWarnings.size === 0) return { graph, record, removed, operator };

  const removedIds = new Set(removed.map(task => task.id));
  const tasks = graph.tasks.filter(task => !removedIds.has(task.id))
    .map(task => ({ ...task, deps: task.deps.filter(id => !removedIds.has(id)) }));
  const events: JournalEvent[] = [];
  let rehashAt: number | undefined;
  // The shared cockpit task reader takes JSONL. Blank the excluded rows so retained park tokens,
  // refusals and other evidence references still name their physical journal lines.
  const lines = (record.classifiedRaw ?? record.raw).split("\n");
  for (const [index, event] of record.events.entries()) {
    const line = physicalLine(record.events, index);
    if (malformedWarnings.has(line) || (event.taskId && removedIds.has(event.taskId))) {
      lines[line - 1] = "";
      continue;
    }
    const buckets = event.event === "run-end" ? ["done", "failed", "human", "blocked", "pending"]
      : event.event === "approval-window-start" ? ["parked"] : [];
    let data = event.data;
    for (const key of buckets) {
      const ids = data[key];
      if (!Array.isArray(ids)) continue;
      const retained = ids.filter(id => !removedIds.has(id));
      if (retained.length !== ids.length) data = { ...data, [key]: retained };
    }
    const row = data === event.data ? event : withPhysicalLine({ ...event, data }, line);
    if (row !== event) lines[line - 1] = JSON.stringify(row);
    if (index === record.rehashAt) rehashAt = events.length;
    events.push(row);
  }
  return { graph: { ...graph, tasks }, record: { ...record, classifiedRaw: lines.join("\n"), events, rehashAt }, removed, operator };
};

const removedLines = (removed: readonly RemovedTask[]): string[] =>
  removed.map(({ id, cause, prior }) => `removed — ${id} — ${cause ?? "cause unrecorded"}${prior ? ` — prior ${prior}` : ""}`);

const summaryText = (summary: OperatorTaskSummary): string => sanitizeTaskText([
  `phase ${summary.phase ?? "unrecorded"}`,
  `last evidence ${summary.lastEvidenceAt ?? "unrecorded"}`,
  `responsible ${[summary.responsible?.role, summary.responsible?.agent].filter(Boolean).join(" / ") || "unrecorded"}`,
  `blocker ${summary.blocker?.kind ?? "none"}`,
  `next action ${summary.blocker?.nextAction ?? "unrecorded"}`,
  `human-decision ${summary.blocker?.decisionRequired ? "yes" : "no"}`,
].join(" · "));

/** The graph tasks this run's record actually speaks about — a row with no recorded fact is silence. */
const recordedTasks = (graph: RunGraph, rows: Map<string, TaskRow>, reruns?: ReadonlyMap<string, string>): Task[] =>
  graph.tasks.filter((task) => {
    if (reruns?.has(task.id)) return true;
    const row = rows.get(task.id);
    return row !== undefined && (
      row.state !== undefined
      || row.lastEventTime !== undefined
      || row.attempts !== undefined
      || row.actor !== undefined
      || row.merged === true
      || row.parkKind !== undefined
    );
  });

const recordedDone = (tasks: readonly Task[], rows: Map<string, TaskRow>): number =>
  tasks.filter((task) => graphTaskStatus(rows.get(task.id)?.state, task.status) === "done").length;

const judgeIndependenceNotes = (events: readonly JournalEvent[]): string[] => {
  // Queue row 34(a) (D-2134 R5): only the newest acceptance row owns this note.
  const acceptance = new Map<string, JournalEvent>();
  const parks = new Map<string, JournalEvent>();
  for (const event of effectiveEvents(events)) {
    if (!event.taskId) continue;
    if (event.event === "gate-result" && event.data.gate === "acceptance") acceptance.set(event.taskId, event);
    if (["task-human", "task-approved", RESUME_RELEASED_EVENT, "task-done", "task-failed", "task-dispatch"].includes(event.event)) {
      parks.set(event.taskId, event);
    }
  }
  // Queue row 626 D3: the current A3 infra park speaks in its own words.
  return [...acceptance].flatMap(([id, event]) => {
    const park = parks.get(id);
    if (park?.event === "task-human" && park.data.kind === "infra"
      && park.data.cause === ADJUDICATOR_INDEPENDENCE_CAUSE && typeof park.data.reason === "string") {
      return [sanitizeTaskText(`${id} ${park.data.reason}`)];
    }
    return event.data.cause !== ADJUDICATOR_INDEPENDENCE_CAUSE && event.data.judgeIndependent === false
      ? [`${sanitizeTaskText(id)} judge not independent`] : [];
  });
};

// WORKER-PROBLEM-REPORT: what a parked task's worker said stopped it, in its own words, until the park is decided.
const workerProblemNotes = (events: readonly JournalEvent[]): string[] => {
  const parks = new Map<string, JournalEvent>();
  for (const event of effectiveEvents(events)) {
    if (event.taskId && ["task-human", "task-approved", RESUME_RELEASED_EVENT, "task-done", "task-failed", "task-dispatch"].includes(event.event)) parks.set(event.taskId, event);
  }
  return [...parks].flatMap(([id, park]) => {
    const problem = park.event === "task-human" ? park.data.workerProblem as { kind?: unknown; detail?: unknown } | undefined : undefined;
    return typeof problem?.detail === "string"
      ? [sanitizeTaskText(`${id} worker reported ${problem.kind === "environment" || problem.kind === "spec" ? `${problem.kind} problem` : "a problem"} (its own claim): ${problem.detail.length > 240 ? `${problem.detail.slice(0, 240)}…` : problem.detail}`)] : [];
  });
};

// Queue row 363 (D-2187 add.3): one note per task whose current engagement (the rows after its newest
// task-approved) holds a reroute-unavailable row, until that task is done.
const rerouteUnavailableNotes = (events: readonly JournalEvent[]): string[] => {
  const engagements = new Map<string, JournalEvent[]>();
  for (const event of effectiveEvents(events)) {
    if (!event.taskId) continue;
    const rows = event.event === "task-approved" ? [] : engagements.get(event.taskId) ?? [];
    if (event.event !== "task-approved") rows.push(event);
    engagements.set(event.taskId, rows);
  }
  return [...engagements].flatMap(([id, rows]) => {
    const row = rows.filter((e) => e.event === "reroute-unavailable").at(-1);
    if (!row || rows.some((e) => e.event === "task-done")) return [];
    return [sanitizeTaskText(`${id} reroute unavailable — no other eligible channel in ${String(row.data.pool)}; ${String(row.data.channel)} re-dispatched (journal line ${physicalLine([row], 0)})`)];
  });
};

/** Every note printed wherever the judge independence notes print (plain body, board, one-line summary). */
const statusNotes = (events: readonly JournalEvent[]): string[] => [...judgeIndependenceNotes(events), ...rerouteUnavailableNotes(events), ...workerProblemNotes(events)];

const renderFrame = (
  cwd: string,
  // No default: the version is the binary's, resolved once by its caller, and a frame that had to
  // invent one would be naming a version nobody can check.
  binaryVersion: string,
  now = Date.now(),
  animationFrame = 0,
  workerLiveness = new Map<string, WorkerLiveness>(),
  journalRowsOnly = false,
  namedRunId?: string,
  observed?: { graph: RunGraph; record: RunRecord | undefined },
): RenderedFrame => {
  const loaded = observed?.graph ?? loadGraph(cwd);
  const original = observed ? observed.record : readRunRecord(cwd, loaded, namedRunId);
  const inputs = original && statusRunInputs(loaded, original);
  const record = inputs?.record;
  const runId = record?.runId;
  const events = record?.events ?? [];
  const newestEvidence = newestNonBeat(events);
  const g = inputs?.graph ?? loaded;
  const judgeNotes = statusNotes(events);
  // The header and every live-phase consumer share this exact process reading. Proved death retires
  // stale phase markers; unknown identity deliberately does not, preserving pre-identity journals.
  const reading = daemonLiveness(events, cwd, runId);
  const supersededBy = runId ? observedSuccessor(cwd, runId, events, reading.state === "alive") : undefined;
  const daemon: DaemonLiveness = supersededBy ? { state: "unknown" } : reading; // as the JSON snapshot reads it
  // The lock line reads a local pid too, so it cannot call a run on another or an unverifiable host active or abandoned.
  const elsewhere = foreignHostText(daemon) ?? (daemon.state === "unknown" && daemon.pid !== undefined ? "liveness unknown" : undefined);
  const runLine = !runId || !record || supersededBy ? null
    : elsewhere ? (runHasEnded(events) ? null : `run ${runId} ${elsewhere}`) : runStatusLine(cwd, runId, events);
  const reruns = testRerunLines(original?.events ?? [], daemon);
  const gateOutcomes = gateRoundOutcomeLines(events);
  const rerunRows = (taskId: string): string[] => {
    const line = reruns.get(taskId);
    return [...(line === undefined ? [] : [line]),
      ...(gateOutcomes.get(taskId) ?? []).map(outcome => `    ${sanitizeTaskText(outcome)}`)];
  };
  const comparable = record?.comparable ?? false;
  const rehashAt = record?.rehashAt;
  const assignments = new Map<string, string>();
  const authorsByTask = new Map<string, readonly string[]>();
  const contexts = new Map<string, number>();
  if (record && comparable) {
    for (const e of events) {
      if (!journalRowsOnly && e.event === "task-dispatch" && e.taskId) {
        const a = e.data.assignment as { adapter?: string; model?: string };
        if (typeof a.adapter === "string" && typeof a.model === "string") {
          assignments.set(e.taskId, `${a.adapter}:${a.model}`);
        }
      }
      if (e.event === "task-done" && e.taskId) {
        const authors = doneAuthors(e.data);
        if (authors) authorsByTask.set(e.taskId, authors);
      }
      if (e.event === "context-sample" && e.taskId && typeof e.data.tokens === "number" && Number.isFinite(e.data.tokens)) {
        contexts.set(e.taskId, e.data.tokens as number); // last write wins
      }
    }
  }
  const projection = recordProjection(record, g, () => !supersededBy && daemon.state !== "dead", supersededBy);
  const ownerless = supersededBy ? new Set<string>() : ownerlessRunningTasks(g, record, daemon, projection.activity);
  const anomalies = supersededBy ? [] : [...runningAnomaly(ownerless), ...(comparable ? pendingScopeGrantLines(events) : [])].map(sanitizeTaskText);
  const taskRows = projection.rows;
  // Preserve the plain table's compact status vocabulary using the same snapshot as its evidence.
  const replayed = new Map([...taskRows].flatMap(([id, row]) => row.state === undefined ? [] : [[id,
    row.state === "running" || row.state === "interrupted" ? "pending" : graphTaskStatus(row.state, "pending"),
  ] as const]));
  const clockFallback = new Date(now);
  const recordedClock = new Date(newestEvidence?.ts ?? now);
  const zoneReference = Number.isFinite(recordedClock.getTime()) ? recordedClock : clockFallback;
  const effective: RunGraph = {
    ...g,
    tasks: g.tasks.map((task) => ({
      ...task,
      status: comparable
        ? journalRowsOnly
          ? graphTaskStatus(taskRows.get(task.id)?.state, task.status)
          : replayed?.get(task.id) ?? task.status
        : task.status,
    })),
  };
  const renderedTasks = journalRowsOnly ? recordedTasks(g, taskRows, reruns) : g.tasks;
  const starved = new Set(blockedTasks(effective).map((t) => t.id));
  // Reverse dependencies share the effective task statuses with the projection.
  const dependents = new Map<string, string[]>();
  for (const task of effective.tasks) {
    if (task.status === "done") continue;
    for (const dep of task.deps) dependents.set(dep, [...(dependents.get(dep) ?? []), task.id]);
  }
  const unicode = visual();
  const divider = unicode ? " · " : " / ";
  // SUP-01: derived by stat() alone, from THIS frame's clock. status stays a reader — nothing here
  // creates, touches or reaps a beat file, so an absent supervision dir stays absent.
  const supervision = readSupervision(cwd, now);
  const width = process.stdout.columns ?? MACHINE_COLUMNS;
  const done = journalRowsOnly
    ? recordedDone(renderedTasks, taskRows)
    : effective.tasks.filter((task) => task.status === "done").length;
  const total = g.tasks.length;
  const ended = comparable && runHasEnded(events);
  const tipPhase = !supersededBy && comparable ? tipVerifyPhase(events) : undefined;
  const verify = runId ? verifyClaim(events, comparable, tipPhase) : undefined;
  const slotFact = supersededBy || daemon.state === "dead" ? undefined : slotNews(events, (ts) => localClockText(ts.slice(11, 19), new Date(ts)));
  // Where an operator can still look: only panes this run's record leaves open (see workerPaneLocators).
  const panes = runId && !supersededBy && comparable
    ? workerPaneLocators(events, runId, keepPanesSetting(cwd))
    : new Map<string, string>();
  const taskIds = new Set(g.tasks.map((task) => task.id));
  const phases = !supersededBy && comparable && daemon.state !== "dead" ? livePhases(events) : new Map<string, Map<string, LivePhase>>();
  for (const taskId of phases.keys()) if (!taskIds.has(taskId) || ownerless.has(taskId)) phases.delete(taskId);
  const allPhases = [...phases.values()].flatMap(own => [...own.values()]);
  const hotPhase = [...allPhases].sort((a, b) => a.order - b.order).at(-1);
  // CG1: the three lead lines — finished, wall, needs you from the CURRENT owed-check fold — open
  // every frame, plain and terminal; the header below keeps every comparability, supersession and verify fact.
  const owed = runId ? currentOwed(events, cwd) : undefined;
  const lead = runId && owed
    ? leadLines(events, owed, {
      // The header's own rule: while the tip is unverified the tally never reads as a finished run.
      tally: comparable ? tipPhase ? `${done}/${total} tasks done` : `${done}/${total} done` : NOT_COMPARABLE_CLAIM,
      tip: verify?.startsWith("test ") ? verify : verify ? `tip ${verify}` : "tip verify pending",
      notes: supersededBy ? [`superseded by ${supersededBy}`] : [],
    }, supersededBy ? { human: 0, failed: 0 } : undefined).map(sanitizeTaskText)
    : [];
  // Row 581: each removed task named once, with its cause, beside the lead — never as a task-state row.
  const removedRows = [
    ...removedLines(inputs?.removed ?? []),
    ...(runId && daemon.state !== "alive" ? stagedCleanupAdvice(cwd, runId) : []),
  ].map(sanitizeTaskText);
  // Row 339 (D-2181 D5): a check the CURRENT fold closed by supersede reads closed, from its fixing head and verify record.
  const closedLines = (owed?.superseded ?? []).map((closed) => {
    const check = owed!.acceptedRisk.find((o) => o.id === closed.id);
    return sanitizeTaskText(`closed — ${check ? `${check.taskId} ${check.gate} ` : ""}${closed.id} superseded from fixing head ${closed.head} — verify record ${closed.artifactPath} sha256 ${closed.artifactSha256}`);
  });

  // OBS-738: recovery facts stay on the journal's two established reducers. The prefix fold keeps an
  // older journal equally readable by asking restoresUpheldFeedback what was funded at that exact
  // restore boundary; current resume-restore rows additionally carry the same task for narration.
  // OBS-1178: both folds read decisions through the one decision fold over the whole journal.
  // Queue row 225 (D-2111): only each task's NEWEST restore speaks — never a historical set.
  const decided = effectiveEvents(events);
  const preservedRefs = preservedRefsByTask(events);
  const newestRestores = new Map<string, number>();
  decided.forEach((event, index) => { if (event.event === "resume-restore" && event.taskId) newestRestores.set(event.taskId, index); });
  const restoredUpheldFeedback = new Set([...newestRestores]
    .filter(([taskId, index]) => restoresUpheldFeedback(decided.slice(0, index), taskId))
    .map(([taskId]) => taskId));
  // OBS-1178: a failed task's newest task-failed row is the token its recheck binds to. Only an
  // effective decision consumes it — a refused or unsound recheck leaves the task failed and the token shown.
  const failureTokens = new Map<string, string>();
  decided.forEach((event, index) => {
    if (!event.taskId || !["task-dispatch", "task-done", "task-failed", "task-human", "task-approved", RESUME_RELEASED_EVENT].includes(event.event)) return;
    if (event.event === "task-failed") failureTokens.set(event.taskId, bindingToken({ line: physicalLine(decided, index), ts: event.ts }));
    else failureTokens.delete(event.taskId);
  });
  const recoveryLinesForTask = (taskId: string): string[] => [
    ...(!supersededBy && failureTokens.has(taskId) && runId
      ? [`failed — ${taskId} — failure ${failureTokens.get(taskId)!} — re-gate landed work with \`tickmarkr approve ${runId} ${taskId} --recheck --park ${failureTokens.get(taskId)!}\``]
      : []),
    ...(preservedRefs.get(taskId) ?? []).flatMap(({ ref, diffCommand }) => [
      `preserved worktree — ${taskId} — ${ref}`,
      `  ${diffCommand}`,
    ]),
    ...(restoredUpheldFeedback.has(taskId) ? [`upheld feedback restored for ${taskId}`] : []),
  ].map(sanitizeTaskText);

  const cells = renderedTasks.map((t) => {
    const folded = journalRowsOnly && comparable ? taskRows.get(t.id) : undefined;
    const st: SurfaceTaskState = folded?.state ?? replayed?.get(t.id) ?? t.status;
    const merged = journalRowsOnly ? folded?.merged === true : st === "done" || st === "completed";
    const failureKind = comparable ? recordedTaskFailureKind(events, t.id) : undefined;
    const terminal = st === "failed" || st === "human";
    // Unknown legacy task-failed events stay red. Typed availability noise is warn-tier only while
    // the run is live; verified quality parks and every unresolved task in an ended run are red.
    // Queue row 397 (D-2187 add.23): a pool-excluded park is recoverable by a readmit or a pool change
    // and a resume, so it stays warn-tier even once the run has ended — never terminal red.
    const redTier = terminal && !(comparable && st === "human" && poolExcludedPark(events, t.id)) && (
      ended
      || (failureKind !== undefined && isQualityFailureParkKind(failureKind))
      || (st === "failed" && failureKind === undefined)
    );
    const livePhase = newestPhase(phases.get(t.id));
    const isStarved = !livePhase && starved.has(t.id);
    const recordedSummary = projection.summaries.get(t.id)!;
    const anomaly = ownerless.has(t.id);
    const summary = anomaly ? { ...recordedSummary, phase: OWNERLESS_RUNNING } : recordedSummary;
    // Attempt labels can restart at zero in legacy engagements. Pair the preparing caption's
    // counter and timestamp from the same dispatch, rather than retaining a prior higher label.
    const dispatch = [...events].reverse().find(event => event.taskId === t.id && event.event === "task-dispatch");
    const projectedPhrase = summary.blocker?.kind === "dependency-wait"
      ? `dep-waiting on ${summary.blocker.prerequisites!.join(", ")}`
      : summary.phase === "terminal"
        ? st === "human" ? `parked${failureKind ? ` (${failureKind})` : ""}` : undefined
        : summary.phase === "preparing" && dispatch
          ? `preparing · attempt ${(Number.isInteger(dispatch.data.attempt) ? dispatch.data.attempt as number : 0) + 1} since ${dispatch.ts.slice(11, 19)}`
          : summary.phase ?? undefined;
    const rawPhrase = anomaly ? OWNERLESS_RUNNING
      : livePhase ? phaseDetail(livePhase, now, workerLiveness.get(t.id)) : projectedPhrase;
    const phrase = rawPhrase === undefined
      ? undefined
      : journalRowsOnly
        ? labelAttemptRuler(localClockText(
          rawPhrase,
          taskClockReference(events, t.id, rawPhrase, clockFallback),
        ))
        : rawPhrase;
    const label = isStarved ? " starved" : phrase ? ` ${phrase}` : "";
    const channel = journalRowsOnly ? folded?.actor ?? "-" : assignments.get(t.id) ?? "-";
    const ctx = contexts.get(t.id);
    // Merged authors are their own fact beside the last dispatch: a carry-only seat authored nothing.
    const authors = authorsNote(authorsByTask.get(t.id), channel);
    const assignCol = [channel, ctx !== undefined ? `ctx ${ctx}` : "", authors ?? ""].filter(Boolean).join(divider);
    const gates = comparable
      ? gateSnapshot(t, events, rehashAt)
      : { states: defaultGateStates(t), priorGraph: false };
    const pane = anomaly ? undefined : panes.get(t.id);
    return { t, st, merged, failureKind, redTier, label, assignCol, isStarved, phrase, channel, ctx, authors, livePhase, pane, summary, anomaly, ...gates };
  });

  const limitRows = (taskId: string) => runningGateLimits(phases.get(taskId)).map(({ gate, limitMs, limitSource }) =>
    `    ${gate} running · limitMs ${limitMs ?? "unknown"} · limitSource ${limitSource}`);

  if (!unicode) {
    // Keep the machine task-title columns intact; projection details occupy their own line.
    // Phase-aware frames use ASCII spinners so pipes never receive terminal-only braille/ANSI.
    const rows = cells.flatMap(({ t, st, merged, label, assignCol, livePhase, states, priorGraph, pane, summary, anomaly }) => {
      const chain = gateChain(states, false);
      const prefix = livePhase ? `  ${ASCII_SPINNER[animationFrame % ASCII_SPINNER.length]} ${t.id} ` : `  ${surfaceTaskBox(st, merged)} ${t.id} `;
      const statusWord = livePhase ? "running" : st === "running" && anomaly ? "anomaly" : surfaceStatusWord(st);
      const suffix = `  ${chain}${priorGraph ? ` ${PRIOR_GRAPH_MARKER}` : ""}  ${statusWord}${label}  ${assignCol}${pane ? `  pane ${pane}` : ""}`;
      // The machine row carries the cockpit's own law (see LAYOUT_PRIORITY and the two-line card):
      // identity is never what a crowded row sheds. `dep-waiting on …` grows with fan-in and alone
      // can exceed the terminal width, and the pre-floor math paid for it out of the TITLE — 20 of
      // 41 rows in a live 41-task run named no task at all. These rows already overflow `width`
      // (a pane name is 60 columns on its own), so the floor costs wrapping, never the graph.
      return [
        `${prefix}${shortGoal(t.title, Math.max(MACHINE_TITLE_FLOOR, width - prefix.length - suffix.length))}${suffix}`,
        `    ${summaryText(summary)}`,
        ...(states.includes(UNCONFIGURED_PROOF_TEXT) ? [`    test ${UNCONFIGURED_PROOF_TEXT}`] : []),
        ...rerunRows(t.id),
        ...limitRows(t.id),
        ...recoveryLinesForTask(t.id).map((line) => `    ${line}`),
      ];
    });
    const zone = journalRowsOnly ? `${divider}zone ${localZoneLabel(zoneReference)}` : "";
    const header = runId
      ? `tickmarkr status${divider}${runLine ?? `run ${runId}`}${zone}${supersededBy ? `${divider}superseded by ${supersededBy}` : ""}${!comparable ? `${divider}${NOT_COMPARABLE_NOTICE}` : ""}${divider}${liveness(events, daemon, now).replaceAll(" · ", divider)}${verify ? `${divider}${verify}` : ""}${slotFact ? `${divider}${slotFact}` : ""}${divider}${tipPhase ? `${done}/${total} tasks done${divider}run not verified` : `${done}/${total} done`}`
      : `tickmarkr status${zone}${divider}no runs yet${divider}${done}/${total} done`;
    const legendLine = `  gates: ${GATE_NAMES.map((gate) => `${GATE_KEYS[gate]} ${gate}`).join(divider)}`;
    // At its machine width and wider the plain print keeps each machine row whole — one row per task and
    // its evidence line after it, which consumers parse. A configured width narrower than that holds for
    // EVERY row: one that overflows wraps beneath its own indent, its identity kept on the first.
    const body = [header, ...anomalies, legendLine, `  ${supervisionText(supervision, divider)}`, ...rows, ...judgeNotes.map((note) => `  ${note}`)];
    const wrapRow = (line: string): string[] => wrapCells(line, width, { continuationPrefix: `${/^ */u.exec(line)![0]}  ` });
    return {
      content: [
        ...leadRows(lead, width),
        ...(width >= MACHINE_COLUMNS ? closedLines : closedLines.flatMap(wrapRow)),
        ...(width >= MACHINE_COLUMNS ? removedRows : removedRows.flatMap(wrapRow)),
        ...(width >= MACHINE_COLUMNS ? body : body.flatMap(wrapRow)),
      ].join("\n"),
      ...(hotPhase ? { hotPhase } : {}),
      ...(runId ? { runId } : {}),
      workerPhases: allPhases.filter((phase) => phase.phase === "worker"),
      events,
    };
  }

  // TTY: the operator-approved task table. The daemon gives this surface a ~110-column pane first;
  // narrower terminals keep the same facts in stacked rows. Every cut/wrap goes through width.ts.
  const boardColumns = Math.max(40, width);
  const dot = dim(" · ");
  const separator = `  ${dim("│")}  `;
  const tipFailed = tipPhase?.state === "failed";
  const anyFailed = cells.some((cell) => cell.redTier);
  const progressTone = anyFailed || tipFailed ? fail : tipPhase ? warn : ok;
  // Attention and failure wear the ONE amethyst here too, so the header leads with its own glyph:
  // ✗ once a verdict is in, ! while the tip is still unverified. Colour cannot carry this.
  const progressGlyph = anyFailed || tipFailed ? GLYPHS.fail : GLYPHS.attention;
  const tally = tipPhase
    ? `${progressTone(`${progressGlyph} ${done}/${total} tasks done`)}${dot}${progressTone("run not verified")}`
    : done === total && total > 0 ? ok(`${done}/${total} done`) : information(`${done}/${total} done`);
  const load1 = os.loadavg()[0] ?? 0;
  const live = `${liveness(events, daemon, now)} · load1 ${load1.toFixed(2)}`
    .replace(/\bdead\b/u, fail("dead"))
    .replace(/\bfinished\b/u, dim("finished"))
    .replace(/\balive\b/u, running("alive"))
    .replaceAll(" · ", dot);
  const facts = [
    title(runId ?? "no runs yet"),
    tally,
    ...(events.length ? [`${events.filter((event) => event.event === "run-resume").length} restarts`] : []),
    ...(events.length ? [`${events.filter((event) => event.event === "escalation").length} escalations`] : []),
    ...(runId && supersededBy ? [warn(`superseded by ${supersededBy}`)] : []),
    ...(runId && !comparable ? [warn(NOT_COMPARABLE_NOTICE)] : []),
    ...(verify === undefined
      ? []
      : [ended && !tipPhase && recordedVerify(events) === "passed"
        ? ok(verify)
        : tipFailed ? fail(`${GLYPHS.fail} ${verify}`) : warn(`${GLYPHS.attention} ${verify}`)]),
    ...(runId ? [live] : []),
    ...(runLine && runLine !== `run ${runId}` ? [runLine] : []),
    ...(slotFact ? [slotFact] : []),
    ...(journalRowsOnly ? [`zone ${localZoneLabel(zoneReference)}`] : []),
  ].join(separator);
  // The brand lockup is two rows and stays two rows at every width: the muted chip, and the running
  // binary's version directly beneath it. The run's own facts continue to the right of both rows and
  // wrap under themselves — the version can never be pushed off its row by a fact that grew, which
  // is the whole point of wrapping the facts against their own column rather than the board's.
  const chipText = " tickmarkr ";
  const versionText = ` v${binaryVersion}`;
  const chipCells = cellWidth(chipText);
  const versionCells = cellWidth(versionText);
  const lockupCells = Math.max(chipCells, versionCells);
  const lockupGap = "  ";
  const lockupGapCells = cellWidth(lockupGap);
  const factColumns = Math.max(1, boardColumns - lockupCells - lockupGapCells);
  // No continuation prefix: the lockup gutter below already indents every fact row, so the fact
  // column starts at the same cell on all of them.
  const factLines = wrapCells(facts, factColumns);
  const besideLockup = (lead: string, factLine: string | undefined): string =>
    factLine === undefined ? lead : `${lead}${lockupGap}${factLine}`;
  const fillLockup = (lead: string, cells: number): string =>
    `${lead}${" ".repeat(lockupCells - cells)}`;
  const headerRows = [
    besideLockup(fillLockup(LIVE.chip(chipText), chipCells), factLines[0]),
    besideLockup(fillLockup(dim(versionText), versionCells), factLines[1]),
    ...factLines.slice(2).map((line) => `${" ".repeat(lockupCells + lockupGapCells)}${line}`),
  ];
  const lastEvent = comparable ? newestEvidence : undefined;
  const nowLine = lastEvent ? [legend(`   now: ${formatProofNarration(lastEvent)}`)] : [];
  const supervisionLegend = legend(`   ${supervisionText(supervision)}`);
  const doneWord = events.some((row) => row.event === "task-done" && row.data.source === "spec") ? "done" : "merged";
  const taskSectionSummary = `${done} of ${total} ${doneWord} · rows in graph order · gates left→right in pipeline order`;
  const taskSection = `  ${ok("▌")} ${title("TASKS")}   ${dim(taskSectionSummary)}`;
  const effortByTask = new Map(foldTaskEffort(g.tasks, record && !comparable ? [] : events)
    .map((task) => [task.taskId, task]));

  const gateMatrix = (states: readonly GateState[]): string => states.map((state) => {
    const glyph = gateBox(state, true);
    const tone = state === "pass" ? ok : state === "fail" ? fail : dim;
    return `${tone(glyph)}  `;
  }).join("");
  const gateHeader = GATE_NAMES.map((gate) => fitCells(gate.slice(0, 2), 3)).join("");
  const noteFor = (cell: (typeof cells)[number]): string => {
    const { t, st, merged, failureKind, redTier, states, priorGraph, isStarved, phrase, ctx, livePhase, pane, authors } = cell;
    const effort = effortByTask.get(t.id);
    const blocking = graphTaskStatus(st, t.status) === "done" ? [] : dependents.get(t.id) ?? [];
    const failed = failedGates(states);
    const human = humanGateSuffix(t, graphTaskStatus(st, t.status), states);
    return [
      livePhase ? `${SPINNER[animationFrame % SPINNER.length]} ${phrase ?? "running"}` : "",
      !livePhase && isStarved ? "starved" : "",
      // Attention and failure wear the ONE amethyst, so the tier word leads with its own glyph —
      // ! for warn, ✗ for failed. That is the distinction that survives NO_COLOR and a pipe.
      !livePhase && !isStarved && !merged
        ? redTier
          ? `${GLYPHS.fail} failed`
          : st === "failed" || st === "human"
            ? `${GLYPHS.attention} ${phrase ?? (st === "failed" ? "warn" : surfaceStatusWord(st))}`
            : phrase ?? surfaceStatusWord(st)
        : "",
      redTier && phrase ? phrase : "",
      priorGraph ? PRIOR_GRAPH_MARKER : "",
      failed.length ? `failed · ${failed.join(", ")}` : "",
      states.includes(UNCONFIGURED_PROOF_TEXT) ? `test ${UNCONFIGURED_PROOF_TEXT}` : "",
      human ? "awaiting approval" : "",
      !merged && failureKind && !phrase?.includes(failureKind) ? failureKind : "",
      (effort?.parks ?? 0) >= 3 ? `parked ×${effort!.parks}` : "",
      (effort?.reviews ?? 0) > 2 ? `${effort!.reviews} review rounds` : "",
      blocking.length ? `blocks ${blocking.join(", ")}` : "",
      pane ? `pane ${pane}` : "",
      ctx !== undefined ? `ctx ${ctx}` : "",
      authors ?? "",
    ].filter(Boolean).join(" · ");
  };

  const staleWorker = (cell: (typeof cells)[number]): boolean =>
    cell.livePhase?.phase === "worker"
    && workerSilenceMs(cell.livePhase, now, workerLiveness.get(cell.t.id)) >= 60_000;
  const tableRows = (): string[] => {
    const rerunBoardRows = (taskId: string): string[] =>
      [...rerunRows(taskId), ...limitRows(taskId)].flatMap((line) => wrapCells(line, boardColumns, { continuationPrefix: "      " }));
    const idWidth = Math.min(8, Math.max(5, ...cells.map((cell) => cellWidth(cell.t.id))));
    const areaWidth = 16;
    const depsWidth = 14;
    const gatesWidth = GATE_NAMES.length * 3;
    const channelWidth = boardColumns >= 140 ? 22 : 12;
    const attemptWidth = 5;
    const noteWidth = boardColumns >= 140 ? 24 : boardColumns >= 120 ? 20 : 14;
    const fixed = 4 + idWidth + areaWidth + depsWidth + gatesWidth + 2 + channelWidth + attemptWidth + noteWidth;
    const taskWidth = boardColumns - fixed;
    const fitColumn = (text: string, columns: number, gap = 2): string =>
      fitCells(text, Math.max(1, columns - gap)) + " ".repeat(Math.min(gap, columns - 1));

    if (taskWidth < 12) {
      return cells.flatMap((cell) => {
        const effort = effortByTask.get(cell.t.id);
        // Only recorded facts, sanitized before the emptiness check: nothing recorded, no evidence row.
        const evidence = sanitizeTaskText(boardSummaryText(cell.summary, cell.merged));
        const deps = cell.t.deps.length ? cell.t.deps.join(", ") : "—";
        const tone = cell.redTier
          ? fail
          : cell.merged
            ? ok
            : cell.anomaly || staleWorker(cell) || cell.st === "failed" || cell.st === "human"
              ? warn
              : cell.livePhase || cell.st === "running"
                ? running
                : dim;
        const machinery = [
          `deps ${deps}`,
          gateMatrix(cell.states),
          cell.channel,
          `att ${effort?.dispatches ?? 0}`,
        ].join("  ");
        return [
          `    ${tone(cell.t.id)}  ${dim(taskArea(cell.t))}  ${sanitizeTaskText(cell.t.title)}`,
          ...wrapCells(`    ${dim(machinery)}`, boardColumns, { continuationPrefix: "      " }),
          ...wrapCells(`    ${dim(noteFor(cell))}`, boardColumns, { continuationPrefix: "      " }).filter((line) => line.trim()),
          ...(evidence ? wrapCells(`    ${dim(evidence)}`, boardColumns, { continuationPrefix: "      " }) : []),
          ...rerunBoardRows(cell.t.id),
          "",
        ];
      });
    }

    const headerRow = `    ${fitColumn("", idWidth, 1)}${fitColumn("area", areaWidth)}${fitColumn("deps", depsWidth)}${fitColumn("task", taskWidth)}${gateHeader}  ${fitColumn("channel", channelWidth)}${fitColumn("att", attemptWidth, 1)}note`;
    const ruleRow = `    ${"─".repeat(boardColumns - 4)}`;
    const rows = cells.flatMap((cell) => {
      const effort = effortByTask.get(cell.t.id);
      const evidence = sanitizeTaskText(boardSummaryText(cell.summary, cell.merged));
      const columns = [
        wrapCells(cell.t.id, idWidth - 1),
        wrapCells(taskArea(cell.t), areaWidth - 2),
        wrapCells(cell.t.deps.length ? cell.t.deps.join(", ") : "—", depsWidth - 2),
        [sanitizeTaskText(cell.t.title)],
        [gateMatrix(cell.states)],
        [cell.channel],
        [String(effort?.dispatches ?? 0)],
        wrapCells(noteFor(cell), noteWidth),
      ];
      const height = Math.max(...columns.map((column) => column.length));
      const idTone = cell.redTier
        ? fail
        : cell.merged
          ? ok
          : cell.anomaly || staleWorker(cell) || cell.st === "failed" || cell.st === "human"
            ? warn
            : cell.livePhase || cell.st === "running"
              ? running
              : dim;
      const titleTone = cell.redTier || cell.livePhase || (effort?.parks ?? 0) >= 3 ? title : dim;
      return [...Array.from({ length: height }, (_, index) =>
        `    ${idTone(fitColumn(columns[0]![index] ?? "", idWidth, 1))}`
        + dim(fitColumn(columns[1]![index] ?? "", areaWidth))
        + dim(fitColumn(columns[2]![index] ?? "", depsWidth))
        + titleTone(fitColumn(columns[3]![index] ?? "", taskWidth))
        + fitCells(columns[4]![index] ?? "", gatesWidth)
        + "  "
        + dim(fitColumn(columns[5]![index] ?? "", channelWidth))
        + dim(fitColumn(columns[6]![index] ?? "", attemptWidth, 1))
        + dim(fitCells(columns[7]![index] ?? "", noteWidth))
      ), ...(evidence ? wrapCells(`    ${dim(evidence)}`, boardColumns, { continuationPrefix: "      " }) : []),
      ...rerunBoardRows(cell.t.id)];
    });
    return [legend(headerRow), dim(ruleRow), ...rows];
  };
  const gatesLegend = legend(`    gates   ${GATE_NAMES.map((gate) => `${gate.slice(0, 2)} ${gate}`).join("  ")}`);
  const recoveryLines = cells.flatMap((cell) => recoveryLinesForTask(cell.t.id));
  const recoverySection = recoveryLines.length === 0 ? [] : [
    "",
    `  ${ok("▌")} ${title("RECOVERY")}`,
    ...recoveryLines.map((line) => legend(`    ${line}`)),
  ];

  const effort = effortPanel(g.tasks, record && !comparable ? undefined : events, boardColumns);
  // The one next action, from facts this frame already holds: only the NEWEST run-end may name the
  // branch, and only while the run has ended — never an older run-end or an inferred branch.
  const endBranch = [...events].reverse().find((event) => event.event === "run-end")?.data.branch;
  const next = supersededBy ? undefined : storyNext({
    tasks: cells.map((cell) => ({ id: cell.t.id, merged: cell.merged, summary: cell.summary })),
    daemonAlive: daemon.state === "alive",
    ...(ended && typeof endBranch === "string" && endBranch !== "" ? { runEnd: { branch: endBranch } } : {}),
    allDone: done === total,
    tipPassed: ended && !tipPhase && recordedVerify(events) === "passed",
  });
  return {
    content: boardRows(
      [
        ...leadRows(lead, boardColumns),
        ...closedLines.flatMap((line) => wrapCells(line, boardColumns, { continuationPrefix: "  " })),
        ...removedRows.flatMap((line) => wrapCells(line, boardColumns, { continuationPrefix: "  " })),
        ...anomalies.flatMap((line) => wrapCells(line, boardColumns, { continuationPrefix: "  " })),
        ...(next === undefined ? [] : [sanitizeTaskText(next)]),
        ...headerRows,
        ...nowLine,
        // Quiet supervision (every tier absent or stood down, no clear obligation) says nothing worth a row.
        ...(supervisionQuiet(supervision) ? [] : [supervisionLegend]),
        "",
        taskSection,
        "",
        ...tableRows(),
        ...recoverySection,
        ...judgeNotes.flatMap((note) => wrapCells(`    ${note}`, boardColumns, { continuationPrefix: "      " })),
        gatesLegend,
        "",
        rule(boardColumns),
        "",
        ...effort,
      ],
      boardColumns,
    ).join("\n"),
    ...(hotPhase ? { hotPhase } : {}),
    ...(runId ? { runId } : {}),
    workerPhases: allPhases.filter((phase) => phase.phase === "worker"),
    events,
  };
};

/** Row 570: replay the newest valid degraded warning using the figures the daemon journaled. */
export const newestDegradedCapture = (events: readonly JournalEvent[]) => {
  for (let i = events.length - 1; i >= 0; i--) {
    const row = events[i]!;
    if (!isDegradedCaptureRow(row)) continue;
    const warning = readDegradedCapture(row);
    if (warning.success) return warning.data;
  }
  return undefined;
};

export const degradedCaptureLine = (w: NonNullable<ReturnType<typeof newestDegradedCapture>>): string =>
  `  baseline degraded: ${sanitizeTaskText(w.command)} took ${formatSpan(w.durationMs)} · reference ${w.referenceMs === null ? "unknown" : formatSpan(w.referenceMs)}`
  + ` · rerun ${w.rerunFiles} · dropped ${w.droppedFiles} · stranded ${w.firstPassStrandedFiles ?? "unknown"}`;

// OBS-1201: the one-shot print closes with where the run's wall went (src/run/wall-budget.ts). A
// window of zero length measured nothing, so it prints nothing; watch frames are untouched. Rows wrap
// to the board width, so narrowing costs rows, never columns.
const wallBudgetLines = (events: readonly JournalEvent[]): string[] => {
  const budget = wallBudget(events);
  if (!budget || budget.wallMs <= 0) return [];
  const columns = Math.max(40, process.stdout.columns ?? 120);
  return [
    `  wall budget ${formatSpan(budget.wallMs)} · each instant once, by priority`,
    ...wallBudgetFacts(budget).map(([label, fact]) => `    ${label} ${fact}`),
  ].flatMap((line) => wrapCells(line, columns, { continuationPrefix: "      " }));
};

/**
 * The compact form a statusline calls, so journal interpretation happens ONCE, inside the product.
 * (An operator-local bash reimplementation counted `tip-verify` events instead of reading the
 * run-end field and scored two runs whose tip verification had FAILED as verified.)
 *
 * One line, one journal read, and every word from the run's own record: the tally and the verdict
 * are folded from the same bytes, so a completion appended between two reads can never be paired
 * with a verdict the other read never saw. Plain text through the task-text sanitizer — a statusline
 * embeds this, so no recorded value may carry a control byte or a row break into its host.
 */
const oneLine = (cwd: string, namedRunId?: string): string => {
  const loaded = loadGraph(cwd);
  const original = readRunRecord(cwd, loaded, namedRunId);
  if (!original) {
    const ownerless = ownerlessRunningTasks(loaded, undefined, { state: "unknown" }, new Map());
    return sanitizeTaskText([`tickmarkr · no runs yet · 0/${loaded.tasks.length} done`, ...runningAnomaly(ownerless)].join(" · "));
  }
  const { graph, record, removed } = statusRunInputs(loaded, original);
  const daemon = daemonLiveness(record.events, cwd, record.runId);
  const supersededBy = observedSuccessor(cwd, record.runId, record.events, daemon.state === "alive");
  const { rows, activity } = recordProjection(record, graph, () => !supersededBy && daemon.state !== "dead", supersededBy);
  const anomalies = supersededBy ? [] : runningAnomaly(ownerlessRunningTasks(graph, record, daemon, activity));
  const claims = record.comparable
    ? [
      `${recordedDone(recordedTasks(graph, rows), rows)}/${graph.tasks.length} done`,
      verifyClaim(record.events, true, undefined) ?? `verify ${recordedVerify(record.events)}`,
    ]
    : [NOT_COMPARABLE_CLAIM, "verify unavailable"];
  // CG1: the lead's facts in one line — lineage first pass, the wall window, and what needs you from
  // the CURRENT fold, so a discharge after run-end moves this line too.
  const { events } = record;
  // A fatal run-end leads right after the run id: no completion fraction or verify state reads first.
  const crash = fatalRunEndCause(events);
  const stop = currentRuntimeStop(events);
  return sanitizeTaskText([
    record.runId, ...(supersededBy ? ["superseded by " + supersededBy] : []), ...(stop ? [stop] : crash ? [`run crashed — ${crash}`] : []), ...claims, firstPassText(endToEndFirstPass(events)), wallText(events), needsYouText(events, currentOwed(events, cwd), supersededBy ? { human: 0, failed: 0 } : undefined),
    ...removedLines(removed), ...statusNotes(events), ...anomalies, ...(!supersededBy && record.comparable ? pendingScopeGrantLines(events) : []),
  ].join(" · "));
};

export async function status(argv: string[], cwd = process.cwd(), opts: StatusOpts = {}): Promise<string> {
  if (argv.some((arg) => arg === "--help" || arg === "-h")) return STATUS_HELP;
  const namedRunId = positionalRunId(argv);
  if (argv.includes("--json")) {
    if (argv.includes("--watch")) throw new Error("status --json cannot be combined with --watch");
    const { StatusSnapshotSchema, statusSnapshot } = await import("./status-snapshot.js");
    return JSON.stringify(StatusSnapshotSchema.parse(statusSnapshot(cwd, namedRunId)));
  }
  if (argv.includes("--oneline")) return oneLine(cwd, namedRunId);
  // ONE manifest read per invocation, here — every frame below names this same version.
  const binaryVersion = await readBinaryVersion();
  // The task-table frame owns its own two-row brand lockup; the four-row global banner would
  // create the second header the approved replacement removes.
  if (!argv.includes("--watch")) {
    const frame = renderFrame(cwd, binaryVersion, opts.now?.() ?? Date.now(), 0, undefined, false, namedRunId);
    const degraded = newestDegradedCapture(frame.events);
    const extra = [...(degraded ? [degradedCaptureLine(degraded)] : []), ...wallBudgetLines(frame.events), ...testCostLines(frame.events)];
    return extra.length ? [frame.content, "", ...extra].join("\n") : frame.content;
  }

  const eventStream = argv.some((arg) => arg === "--events" || arg === "--jsonl" || arg === "--decision-events");
  const webhookUrl = opts.webhookUrl
    ?? optionValue(argv, "--webhook")
    ?? process.env.TICKMARKR_DECISION_WEBHOOK;
  const postWebhook = opts.postWebhook ?? defaultPostWebhook;
  const iterations = opts.iterations ?? Infinity;
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const bounded = Number.isFinite(iterations);
  if (!bounded && !eventStream && !argv.includes("--plain") && process.stdin.isTTY === true && process.stdout.isTTY === true) {
    const { ui } = await import("./ui.js");
    const result = await ui([...(namedRunId ? [namedRunId] : []), "--view", "run"], {}, cwd);
    if (typeof result !== "string") throw new Error(result.out);
    return "";
  }
  const frames: string[] = [];
  const eventLines: string[] = [];
  const sep = "\n---\n";
  const tty = !eventStream && visual();
  const workerLiveness = new Map<string, WorkerLiveness>();
  const herdr = !eventStream && HerdrDriver.available() ? new HerdrDriver() : undefined;
  const readWorkerOutput = opts.readWorkerOutput ?? (herdr
    ? async (taskId: string, attempt: number, runId: string) => {
        const name = formatOwnedName({ role: "worker", taskId, attempt, runId });
        try {
          return await herdr.read({ id: name, name, cwd }, 80);
        } catch {
          return undefined;
        }
      }
    : undefined);
  // Retiring a task that is no longer running is bookkeeping over data already in hand, so it stays
  // on the frame path where the board can rely on it every redraw.
  const retireInactiveWorkers = (active: LivePhase[]) => {
    const activeIds = new Set(active.map((phase) => phase.taskId));
    for (const taskId of workerLiveness.keys()) if (!activeIds.has(taskId)) workerLiveness.delete(taskId);
  };
  const scrapeWorkerOutput = async (active: LivePhase[], runId: string | undefined, observedAt: number) => {
    if (!readWorkerOutput || !runId) return;
    // allSettled, never all: Promise.all resolves the moment ONE pane read rejects, which would
    // clear the single-flight guard while a sibling read is still hung on its socket and let the
    // next budget start a second, overlapping scrape. Every read must settle before the guard drops.
    await Promise.allSettled(active.map(async (phase) => {
      const output = await readWorkerOutput(phase.taskId, phase.attempt, runId);
      if (output === undefined) return;
      const snapshot = normalizeStallSnapshot(output);
      const prior = workerLiveness.get(phase.taskId);
      if (!prior || prior.phaseStartedAt !== phase.startedAt) {
        const hasOutput = snapshot.trim().length > 0;
        workerLiveness.set(phase.taskId, {
          phaseStartedAt: phase.startedAt,
          snapshot,
          hasOutput,
          lastOutputAt: hasOutput ? observedAt : phase.startedAt,
        });
        return;
      }
      if (snapshot !== prior.snapshot && snapshot.trim().length > 0) {
        prior.hasOutput = true;
        prior.lastOutputAt = observedAt;
      }
      prior.snapshot = snapshot;
    }));
  };
  // The scrape's own clock, and the reason a hung pane cannot freeze the board: it is STARTED here
  // and never awaited, so the frame loop walks straight past it. `scrapeInFlight` is what keeps a
  // scrape that outlives its budget from being joined by a second one — a wedged pane read would
  // otherwise accumulate one outstanding socket read per elapsed budget for as long as it hangs.
  let scrapeInFlight = false;
  let lastScrapeAt = Number.NEGATIVE_INFINITY;
  const scheduleWorkerScrape = (frame: RenderedFrame, observedAt: number) => {
    if (scrapeInFlight || observedAt - lastScrapeAt < SCRAPE_MS) return;
    scrapeInFlight = true;
    lastScrapeAt = observedAt;
    void scrapeWorkerOutput(frame.workerPhases, frame.runId, observedAt)
      .catch(() => undefined)
      .finally(() => { scrapeInFlight = false; });
  };
  let decisionRunId: string | undefined;
  let journalCursor = 0;
  const consumeDecisionEvents = (runId: string | null | undefined, snapshot?: Pick<JournalSnapshot, "events" | "pendingLine">): DecisionEvent[] => {
    if (!runId) return [];
    if (decisionRunId !== runId) {
      decisionRunId = runId;
      journalCursor = 0;
    }
    const events = snapshot?.events ?? [];
    const journalEvents = snapshot?.pendingLine === undefined ? events
      : events.filter((_, index) => physicalLine(events, index) < snapshot.pendingLine!);
    const newestLine = journalEvents.length ? physicalLine(journalEvents, journalEvents.length - 1) : 0;
    if (newestLine < journalCursor) journalCursor = 0;
    const fresh = decisionEventsFromJournal(journalEvents, runId, stateDirName(cwd))
      .filter((event) => event.sequence > journalCursor);
    journalCursor = newestLine;
    if (webhookUrl) {
      for (const event of fresh) {
        if (event.tier === "decision") postWebhookFireAndForget(postWebhook, webhookUrl, event);
      }
    }
    return fresh;
  };
  // SUP-06: the live board IS the `watch` tier, so it is the only process that can beat it — which is
  // why that tier could only ever print ABSENT about itself while every other seat had a beater. A word
  // one tier can only ever say in one of its five states trains every reader to skip it.
  //
  // Armed ONLY when UNBOUNDED. A bounded render is a READER, and the purity fence (D-02: a bounded
  // --watch leaves .tickmarkr/ byte-identical) is exactly the test that catches a reader beating on a
  // watcher's behalf, which would report every dead tier healthy. Armed BEFORE the first frame, so the
  // board's own first print already names its tier armed rather than one interval later.
  //
  // The handle is HELD and stood down in the finally. Discarding it is not a smaller version of this —
  // it INVERTS it: armSupervision's interval outlives the board in any host that outlives one board, so
  // a dead board keeps writing and reads ARMED. That is the over-claiming direction, the one an operator
  // acts on, and the one this instrument exists to close.
  const boardObservation = !bounded && namedRunId && process.env[WATCH_OWNER_ENV] ? observeNamedRun(cwd, namedRunId) : undefined;
  const armed = bounded || boardObservation ? undefined : armWatchSupervision(cwd, opts.supervisionBeatMs);
  let alternateScreen = false;
  const leaveAlternateScreen = () => {
    if (!alternateScreen) return;
    alternateScreen = false;
    process.stdout.write(LEAVE_ALTERNATE_SCREEN);
  };
  let titleSaved = false;
  const restoreTitle = () => {
    if (!titleSaved) return;
    titleSaved = false;
    process.stdout.write(RESTORE_TERMINAL_TITLE);
  };
  const updateTitle = (hotPhase: LivePhase | undefined, nowMs: number) => {
    if (!hotPhase) {
      if (titleSaved) {
        process.removeListener("exit", restoreTitle);
        restoreTitle();
      }
      return;
    }
    if (!titleSaved) {
      process.stdout.write(SAVE_TERMINAL_TITLE);
      titleSaved = true;
      process.once("exit", restoreTitle);
    }
    process.stdout.write(`\x1b]0;⏳ ${hotPhase.taskId} ${phaseLabel(hotPhase)} ${fmtElapsed(nowMs - hotPhase.startedAt)}\x07`);
  };
  const signalHandlers: Array<["SIGINT" | "SIGTERM", () => void]> = [];
  let exitingFromSignal = false;
  const exitFromSignal = (code: number) => () => {
    if (exitingFromSignal) return;
    exitingFromSignal = true;
    armed?.disarm();
    boardObservation?.close();
    if (titleSaved) {
      process.removeListener("exit", restoreTitle);
      restoreTitle();
    }
    if (!alternateScreen) {
      process.exit(code);
      return;
    }
    process.removeListener("exit", leaveAlternateScreen);
    alternateScreen = false;
    process.stdout.write(LEAVE_ALTERNATE_SCREEN, () => process.exit(code));
  };
  if (!bounded && !eventStream && tty) {
    process.stdout.write(ENTER_ALTERNATE_SCREEN);
    alternateScreen = true;
    process.once("exit", leaveAlternateScreen);
  }
  if (!bounded) {
    for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
      const handler = exitFromSignal(code);
      signalHandlers.push([signal, handler]);
      process.once(signal, handler);
    }
  }

  try {
    for (let i = 0; i < iterations; i++) {
      if (boardObservation?.stopRequested()) break;
      const nowMs = now();
      let observed: { graph: RunGraph; record: RunRecord | undefined } | undefined;
      let decisionEvents: DecisionEvent[] = [];
      if (eventStream) {
        const { runId, locked } = selectedStatusRun(cwd, namedRunId);
        if (runId) decisionEvents = consumeDecisionEvents(runId, readStatusJournal(cwd, runId, locked === runId));
      } else if (webhookUrl) {
        const graph = loadGraph(cwd);
        const record = readRunRecord(cwd, graph, namedRunId);
        observed = { graph, record };
        decisionEvents = consumeDecisionEvents(record?.runId, record);
      }
      let frame: RenderedFrame | undefined;
      if (eventStream) {
        for (const event of decisionEvents) {
          const line = JSON.stringify(event);
          process.stdout.write(line + "\n");
          if (bounded) eventLines.push(line);
        }
        if (decisionEvents.length === 0) process.stderr.write("status: keepalive\n");
      } else {
        frame = renderFrame(cwd, binaryVersion, nowMs, i, workerLiveness, true, namedRunId, observed);
        if (tty) {
          updateTitle(frame.hotPhase, nowMs);
          process.stdout.write(`\x1b[2J\x1b[H${frame.content}\n${legend(` watching · refresh ${FRAME_MS / 1000}s · ^C to quit`)}`);
        } else {
          process.stdout.write(frame.content + sep);
        }
        if (bounded) frames.push(frame.content);
      }
      if (i + 1 < iterations) {
        if (frame) {
          retireInactiveWorkers(frame.workerPhases);
          scheduleWorkerScrape(frame, nowMs);
        }
        await sleep(FRAME_MS);
      }
    }
  } finally {
    // Stops the interval as well as recording the hand-off: a board that returns must not leave a
    // timer beating for it. A board that is KILLED never reaches here, its beat ages out, and the
    // tier reads STALE — armed-then-lost, which is the truth about a killed board.
    // Boards OVERLAP — a second pane is one keystroke away — and the stand-down marker speaks for the
    // whole tier, so this hand-off is recorded only when no other board is still present (see
    // armSupervision's presence files). Otherwise the first pane closed would render the second
    // pane's own tier down while it is drawing frames.
    armed?.disarm();
    boardObservation?.close();
    if (titleSaved) {
      process.removeListener("exit", restoreTitle);
      restoreTitle();
    }
    for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
    if (alternateScreen) {
      process.removeListener("exit", leaveAlternateScreen);
      leaveAlternateScreen();
    }
  }
  return bounded ? eventStream ? eventLines.join("\n") : frames.join(sep) : "";
}
