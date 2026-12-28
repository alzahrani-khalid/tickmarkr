import { GATE_NAMES, type Task } from "../graph/schema.js";
import type { DecisionPark } from "./decision-verbs.js";
import {
  failedGateRowBeforePark, foldDecisions, GATE_SATISFIED_RELEASE, PARK_KEPT_EVENT, physicalLine, RECHECK_RELEASE, type JournalEvent,
} from "./journal.js";
import { waiveProof } from "./waive-proof.js";

/** Row 418: the enabled gates an infra park recorded; absent or malformed → every gate (the strictest proof). */
const parkGates = (v: unknown): readonly string[] =>
  Array.isArray(v) && v.length > 0 && v.every((g) => typeof g === "string") ? v as string[] : GATE_NAMES;

/** A refused recheck or waiver can reprint a park without running anything. Re-read its original
 * proof only across withdrawn decisions, never across new work or measurements. */
function reviewProofAtPark(events: readonly JournalEvent[], taskId: string, park: number, proofPark: number) {
  if (proofPark < park) {
    const { refused } = foldDecisions(events.slice(0, park + 1));
    const changed = { ok: false, missing: "review", reason: "the original review proof no longer applies to this park" } as const;
    let withdrawn = false;
    for (let i = proofPark + 1; i < park; i++) {
      const row = events[i]!;
      if (row.taskId !== taskId) continue;
      if (row.event === "task-approved") {
        if ((row.data.release !== RECHECK_RELEASE && row.data.release !== GATE_SATISFIED_RELEASE)
          || !refused.has(physicalLine(events, i))) return changed;
        withdrawn = true;
      } else if (row.event === "task-human") {
        if (!withdrawn || !row.data.decisionRefusal) return changed;
        withdrawn = false;
      } else if (["task-dispatch", "worker-launch", "worker-result", "worker-result-harvested",
        "recheck-battery", "gate-result", "task-done", "task-failed"].includes(row.event)) return changed;
    }
    if (!withdrawn) return changed;
  }
  return waiveProof(events.slice(0, proofPark + 1), taskId, parkGates(events[proofPark]!.data.enabledGates));
}

/** The newest park a decision binds to, read the one way this command reads it. */
export interface NewestPark {
  /** Index into the journal's event array; `line` is the physical 1-based journal line. */
  index: number;
  line: number;
  ts: string | undefined;
  /** The daemon-recorded kind (task-human data.kind), never inferred from prose. */
  kind: string | undefined;
  reason: string | undefined;
  approveCommand?: string;
  /** A diff-cap park records its triggering gate. Other parks read their preceding gate evidence. */
  failedGate: string | undefined;
  /** A pre-dispatch human gate whose reason marks it permanent by design (see isTombstonePark). */
  tombstone: boolean;
  /** OBS-1202: a stall park's recorded reap failure (task-human data.reapFailure) — its census is unproven. */
  reapFailure?: string;
  reviewWaiveProof?: DecisionPark["reviewWaiveProof"];
}

/**
 * There is no closed park kind for a declaration-shaped retirement, so the evidence is the one the
 * daemon recorded: a pre-dispatch human-gate park whose reason carries the task's own title, where the
 * spec declares the tombstone. Read narrowly on purpose — every other kind is actionable regardless of prose.
 */
export function isTombstonePark(kind: string | undefined, reason: string | undefined): boolean {
  // Declaration retirements use an explicit title marker: either an em-dash-delimited
  // `— tombstone` suffix or the canonical `tombstone, never dispatched` phrase. A task title
  // that merely discusses tombstones is still an ordinary, actionable human gate.
  return kind === "human-gate"
    && /(?:\s—\s+tombstone\b|\btombstone,\s*never dispatched\b)/iu.test(reason ?? "");
}

/** What the daemon records when `title`'s human gate parks. */
export const humanGateReason = (title: string): string => `humanGate: "${title}" requires approval before dispatch`;

/** A task whose spec retired it. It never runs, whatever was decided on a park of the task that had its id before. */
export const isTombstoneTask = (task: Pick<Task, "humanGate" | "title">): boolean =>
  task.humanGate === true && isTombstonePark("human-gate", humanGateReason(task.title));

/** `park` as it stands for `task` now: the task can have been recompiled since it parked, into another one or into a tombstone. */
export const parkNow = (park: NewestPark, task: Pick<Task, "humanGate" | "title">): NewestPark => ({
  ...park, tombstone: park.tombstone || isTombstoneTask(task),
  ...(park.reason === undefined ? {} : { reason: park.reason.replace(/^humanGate: ".*?" requires approval before dispatch/s, () => humanGateReason(task.title)) }),
});

export function newestPark(
  events: readonly JournalEvent[],
  taskId: string,
  /** Physical zero-based source indexes corresponding one-for-one with `events`. */
  sourceIndexes?: readonly number[],
): NewestPark | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.event !== "task-human" || e.taskId !== taskId) continue;
    const kind = typeof e.data.kind === "string" ? e.data.kind : undefined;
    const reason = typeof e.data.reason === "string" ? e.data.reason : undefined;
    // Row 584 (D-2187 add.670): a sibling red may follow the cap trip in the same battery.
    const failed = kind === "diff-cap" ? undefined : failedGateRowBeforePark(events, taskId, i);
    const failedGate = kind === "diff-cap" && (e.data.failedGate === "acceptance" || e.data.failedGate === "review")
      ? e.data.failedGate : failed?.gate;
    // A graph-changed resume that kept this park recorded whether the task it is now is a tombstone, where the park says otherwise.
    const keptAs = events.slice(i + 1).filter((row) => row.event === PARK_KEPT_EVENT && row.taskId === taskId
      && row.data.park === physicalLine(events, i)).at(-1)?.data.tombstone;
    return {
      index: i, line: sourceIndexes?.[i] === undefined ? physicalLine(events, i) : sourceIndexes[i]! + 1, ts: typeof e.ts === "string" ? e.ts : undefined, kind, reason,
      approveCommand: typeof e.data.approveCommand === "string" ? e.data.approveCommand : undefined,
      failedGate, tombstone: typeof keptAs === "boolean" ? keptAs : isTombstonePark(kind, reason),
      ...(kind === "stall" && typeof e.data.reapFailure === "string" ? { reapFailure: e.data.reapFailure } : {}),
      // Row 418 (D-2187 add.84): the proof reader decides whether this infra review park admits a waive.
      // Only the row the park's failed gate was read from, and only a no-verdict one (a pass:false review
      // of an infra park keeps approve and recheck); the enabled gates are the ones the park recorded,
      // so every surface reads one proof — unrecorded → every gate, never a laxer proof.
      ...(kind === "infra" && failed?.proofPark !== undefined
        ? { reviewWaiveProof: reviewProofAtPark(events, taskId, i, failed.proofPark) } : {}),
    };
  }
  return undefined;
}
