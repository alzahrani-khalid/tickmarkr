import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { loadGraph, stateDirName } from "../../graph/graph.js";
import { GATE_NAMES } from "../../graph/schema.js";
import { STALE_RUNNING_RECOVERY } from "../../run/daemon.js";
import { decisionCommands } from "../../run/decision-verbs.js";
import { effectiveEvents, fatalRunEndCause, Journal, type JournalEvent, scopeDefinitionHash } from "../../run/journal.js";
import { currentRuntimeStop } from "../../run/node-runtime.js";
import { UNCONFIGURED_PROOF_TEXT } from "../../run/outcome.js";
import { parkNow } from "../../run/newest-park.js";
import { newestPark, parkToken } from "./approve.js";
import { currentOwed } from "./report.js";
import { daemonLiveness, observedSuccessor, degradedCaptureLine, DegradedCaptureSchema, newestDegradedCapture, ownerlessRunningTasks, OWNERLESS_RUNNING, livePhases, readRunRecord, recordProjection, runningGateLimits, sanitizeTaskText, statusRunInputs } from "./status.js";

const instant = z.iso.datetime({ offset: true });
const gate = z.enum(["unknown", "not-run", "disabled", "queued", "running", "passed", "failed"]);
const bucket = z.array(z.string()).nullable();

/** Closed wire contract. Required fields carry explicit unknowns. */
export const StatusSnapshotSchema = z.strictObject({
  version: z.literal(1),
  runId: z.string().min(1),
  sequence: z.number().int().nonnegative(),
  observedAt: instant,
  daemon: z.enum(["alive", "dead", "unknown"]),
  lifecycle: z.enum(["PENDING", "RUNNING", "PARTIAL", "APPROVED", "COMPLETE", "UNKNOWN"]),
  runtimeStop: z.string().optional(),
  supersededBy: z.string().optional(),
  verdict: z.strictObject({
    green: z.boolean(),
    fatal: z.boolean(),
    currentTip: z.enum(["passed", "not required", "pending", "failed", "unknown"]),
    buckets: z.strictObject({ failed: bucket, human: bucket, blocked: bucket, pending: bucket }),
    outstanding: z.discriminatedUnion("known", [
      z.strictObject({ known: z.literal(true), debt: z.number().int().nonnegative(), checks: z.array(z.string()) }),
      z.strictObject({ known: z.literal(false), reason: z.string().min(1) }),
    ]),
  }),
  approvalWindow: z.strictObject({ opensAt: instant, closesAt: instant, parked: z.array(z.string()) }).nullable(),
  tasks: z.array(z.strictObject({
    id: z.string(), title: z.string(), deps: z.array(z.string()),
    state: z.enum(["unknown", "pending", "running", "completed", "merged", "failed", "human", "blocked"]),
    gates: z.strictObject({ build: gate, test: gate, lint: gate, evidence: gate, scope: gate, acceptance: gate, review: gate }),
    tries: z.strictObject({
      round: z.number().int().positive().nullable(),
      budget: z.number().int().positive(),
      launches: z.number().int().nonnegative(),
    }),
    seats: z.strictObject({ worker: z.string().nullable(), judge: z.string().nullable(), reviewer: z.string().nullable() }),
    startedAt: instant.nullable(), endedAt: instant.nullable(),
    now: z.strictObject({
      phase: z.string().nullable(), since: instant.nullable(), blocker: z.string().nullable(), nextAction: z.string().nullable(),
      runningGates: z.array(z.strictObject({
        gate: z.enum(["acceptance", "review", "test"]),
        limitMs: z.number().int().positive().nullable().optional(),
        limitSource: z.enum(["run-start", "resume", "default", "baseline", "unknown"]).optional(),
      })).optional(),
    }),
  })),
  parks: z.array(z.strictObject({
    taskId: z.string(), kind: z.string().nullable(), reason: z.string().nullable(), token: z.string().nullable(),
    commands: z.array(z.strictObject({ verb: z.enum(["approve", "waive", "uphold", "recheck"]), command: z.string() })),
    noDecision: z.string().nullable(),
    /** Changes when the task's definition does. A park, and its token, can outlive such a change (`resume --graph-changed`). */
    definition: z.string().optional(),
  })),
  /** False when the graph was compiled again since this run: `tasks` describe the new graph, and `parks` this run's tasks. */
  comparable: z.boolean().optional(),
  // Row 581 records removal history in an optional list beside the task-state rows.
  removed: z.array(z.strictObject({ id: z.string(), cause: z.string().nullable(), prior: z.string().nullable() })).optional(),
  // Row 570: the newest degraded baseline capture the daemon journaled; absent for a clean capture.
  degradedCapture: DegradedCaptureSchema.extend({ line: z.string() }).optional(),
});

export type StatusSnapshot = z.infer<typeof StatusSnapshotSchema>;

const text = (value: unknown): string | null => typeof value === "string" ? value : null;
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const last = (events: readonly JournalEvent[], name: string, gate?: string): JournalEvent | undefined =>
  [...events].reverse().find(row => row.event === name && (gate === undefined || row.data.gate === gate));

/** Journal evidence closes a window; the observer's clock never invents an expiry event. */
const approvalWindow = (events: readonly JournalEvent[]): StatusSnapshot["approvalWindow"] => {
  let window: StatusSnapshot["approvalWindow"] = null;
  for (const row of events) {
    if (row.event === "approval-window-start") {
      const ms = row.data.windowMs;
      const opens = Date.parse(row.ts);
      window = typeof ms === "number" && Number.isFinite(ms) && ms >= 0 && Number.isFinite(opens)
        && Array.isArray(row.data.parked) && row.data.parked.every(id => typeof id === "string")
        ? { opensAt: row.ts, closesAt: new Date(opens + ms).toISOString(), parked: row.data.parked } : null;
    } else if (["approval-window-expired", "task-approved", "task-dispatch", "run-end", "run-start", "run-resume"].includes(row.event)) {
      window = null;
    }
  }
  return window;
};

/** Pure reader: one journal read supplies lifecycle, current debt, task facts and decisions. */
export function statusSnapshot(cwd: string, runId?: string): StatusSnapshot {
  const loaded = loadGraph(cwd);
  // Unlike the live text board, the unnamed machine snapshot selects the newest journalled run.
  const selected = runId ?? Journal.latestRunId(cwd, { withJournal: true });
  if (!selected) throw new Error("no runs yet — status --json requires a run");
  const original = readRunRecord(cwd, loaded, selected)!;
  const source = join(cwd, stateDirName(cwd), "runs", original.runId, "journal.jsonl");
  const { graph, record, operator, removed } = statusRunInputs(loaded, original, source);
  const events = effectiveEvents(record.events);
  const liveness = daemonLiveness(events, cwd, original.runId);
  const supersededBy = observedSuccessor(cwd, original.runId, events, liveness.state === "alive");
  const stop = supersededBy ? undefined : currentRuntimeStop(events);
  const daemon = supersededBy ? "unknown" : liveness.state;
  const sequence = original.raw.split("\n").length - (original.raw.endsWith("\n") ? 1 : 0);
  const observedAt = Date.now();
  const basis = createHash("sha256").update(original.raw).digest("hex");
  const readable = original.unreadableLines?.length === 0;
  const fold = currentOwed(events, cwd);
  // Both folds derive from the same journal read. A run-end's owedChecks copy is history.
  const state = operator.snapshot({
    graph, definitionGraph: loaded, sequence, observedAt, readable, daemonDead: daemon === "dead" || !!supersededBy,
    owed: { basis, fold }, basis,
  });
  const projection = recordProjection(record, graph, () => !supersededBy && daemon !== "dead", supersededBy);
  const ownerless = ownerlessRunningTasks(graph, record, liveness, projection.activity);
  const phases = !supersededBy && record.comparable && daemon !== "dead" ? livePhases(events) : undefined;
  const tasksById = new Map(state.tasks.map(task => [task.id, task]));
  const parks: StatusSnapshot["parks"] = [];
  const tasks = graph.tasks.map(task => {
    const own = events.filter(row => row.taskId === task.id);
    const dispatch = last(own, "task-dispatch");
    const repair = last(own, "repair-attempt");
    const assignment = object(dispatch?.data.assignment);
    const acceptance = last(own, "gate-result", "acceptance");
    const invocations = acceptance?.data.invocations;
    const judge = Array.isArray(invocations) ? text(object(invocations.at(-1)).channel) : null;
    const reviewer = text(last(own, "gate-result", "review")?.data.reviewer);
    const state = tasksById.get(task.id);
    const runningGates = runningGateLimits(phases?.get(task.id));
    const summary = projection.summaries.get(task.id)!;
    if (!supersededBy && state?.state === "human") {
      const newest = newestPark(events, task.id);
      if (newest) {
        const park = parkNow(newest, task);
        const decision = decisionCommands(record.runId, task.id, park);
        parks.push({ taskId: task.id, kind: park.kind ?? null, reason: park.reason ?? null,
          token: parkToken(park) ?? null, commands: [...decision.commands], noDecision: decision.noDecision, definition: scopeDefinitionHash(task) });
      }
    }
    // The version-one wire schema has a closed gate-state enum. The disposition
    // qualifies the task phase while the test cell retains its non-verdict state.
    const phase = state?.gates.test?.testProof
      ? [summary.phase, `test ${UNCONFIGURED_PROOF_TEXT}`].filter(Boolean).join(" · ")
      : summary.phase;
    const anomaly = !supersededBy && ownerless.has(task.id);
    return {
      id: task.id, title: task.title, deps: task.deps,
      state: anomaly && state?.state === "running" ? "unknown" : state?.state ?? "unknown",
      gates: Object.fromEntries(GATE_NAMES.map(name => [name, state?.gates[name]?.state ?? "unknown"])),
      tries: {
        round: Number.isInteger(dispatch?.data.attempt) ? Number(dispatch!.data.attempt) + 1 : null,
        budget: Number.isInteger(repair?.data.of) ? Number(repair!.data.of) + 1 : 3,
        launches: own.filter(row => row.event === "worker-launch").length,
      },
      seats: { worker: typeof assignment.adapter === "string" && typeof assignment.model === "string"
        ? `${assignment.adapter}:${assignment.model}` : null, judge, reviewer },
      startedAt: own.find(row => row.event === "task-dispatch")?.ts ?? null,
      endedAt: last(own, "merge")?.ts ?? null,
      now: supersededBy ? { phase: "superseded", since: summary.lastEvidenceAt, blocker: null, nextAction: null } : anomaly
        ? { phase: OWNERLESS_RUNNING, since: null, blocker: "ownerless-running", nextAction: STALE_RUNNING_RECOVERY }
        : { phase, since: summary.lastEvidenceAt, blocker: summary.blocker?.kind ?? null, nextAction: summary.blocker?.nextAction ?? null,
          ...(runningGates.length ? { runningGates } : {}) },
    };
  });
  const degraded = newestDegradedCapture(events);
  return StatusSnapshotSchema.parse({
    version: 1, runId: record.runId, sequence: original.raw.length ? sequence : 0,
    observedAt: new Date(observedAt).toISOString(), daemon, lifecycle: supersededBy || stop !== undefined ? "PARTIAL" : state.lifecycle,
    ...(supersededBy ? { supersededBy } : {}),
    ...(stop === undefined ? {} : { runtimeStop: sanitizeTaskText(stop) }),
    verdict: {
      green: !supersededBy && stop === undefined && state.green, fatal: fatalRunEndCause(events) !== undefined, currentTip: state.currentTip,
      buckets: Object.fromEntries(Object.entries(state.buckets).map(([name, ids]) => [name, ids ?? null])),
      outstanding: !readable ? { known: false, reason: "complete journal holds an invalid line" }
        : state.debt === "unknown" ? { known: false, reason: fold.unknown.map(item => item.reason).join("; ") || "current owed checks unknown" }
          : { known: true, debt: state.debt, checks: state.outstanding },
    },
    approvalWindow: supersededBy || stop !== undefined ? null : approvalWindow(events), tasks, parks, comparable: record.comparable,
    ...(removed.length ? { removed } : {}),
    ...(degraded ? { degradedCapture: { ...degraded, line: degradedCaptureLine(degraded).trim() } } : {}),
  });
}
