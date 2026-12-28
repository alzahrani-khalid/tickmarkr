import { hasUnconfiguredTestProof, isUnconfiguredProof, UNCONFIGURED_PROOF } from "./outcome.js";
import { graphDefinitionHash } from "../graph/graph.js";
import { GATE_NAMES, type RunGraph } from "../graph/schema.js";
import { engagementComparable, removedTasks, RESUME_RELEASED_EVENT, type JournalEvent, type OwedFold } from "./journal.js";

/** An evidence identity is a physical journal line, never a filtered row ordinal. */
export interface EvidenceIdentity { source: string; line: number; id: string; generation?: number }
export interface OperatorRecord extends EvidenceIdentity { event: JournalEvent }
export type OperatorTaskState = "unknown" | "pending" | "running" | "completed" | "merged" | "failed" | "human" | "blocked";
export type OperatorGateState = "unknown" | "not-run" | "disabled" | "queued" | "running" | "passed" | "failed";
export interface OperatorGate { state: OperatorGateState; testProof?: typeof UNCONFIGURED_PROOF; evidence?: EvidenceIdentity }
export interface GateActivity {
  state: "queued" | "running"; gate?: string; reason?: "suite-wait" | "host-degraded";
  count?: number; evidence: EvidenceIdentity;
}
export interface OperatorTask {
  id: string; title?: string; state: OperatorTaskState; merged: boolean;
  dispatches: number; attempt?: number; path?: string; pane?: string; alarmMs?: number;
  parkKind?: string; evidence?: EvidenceIdentity; mergeEvidence?: EvidenceIdentity;
  gates: Record<string, OperatorGate>;
  gateActivity?: GateActivity;
  /** BD-1: the board's per-task counters — latest dispatch channel, review verdicts drawn, human parks. */
  channel?: string; reviewRounds: number; parks: number;
  /** Distinct producing channels of the merged subject from task-done; "unknown" names unattributed preserved work.
   * Kept apart from `channel`: the last-dispatched seat may have authored nothing. */
  authors?: readonly string[];
  /** The spec called it done: somebody else completed it, and no gate or merge of this run speaks for it. */
  bySpec?: true;
}
export interface OperatorSnapshot {
  sequence: number; observedAt: number; lastEventAt?: string; firstEventAt?: string;
  /** BD-1 header counts: run-resume and escalation rows seen. */
  resumes: number; escalations: number;
  lifecycle: "PENDING" | "RUNNING" | "PARTIAL" | "APPROVED" | "COMPLETE" | "UNKNOWN";
  label: string; green: boolean; currentTip: "passed" | "not required" | "pending" | "failed" | "unknown";
  graphAvailability?: { status: "readable" | "absent" | "unreadable"; error?: string };
  testProof?: typeof UNCONFIGURED_PROOF;
  comparable: boolean; comparison: "matching graph" | "not comparable";
  merged: number; planned?: number; tasks: readonly OperatorTask[];
  buckets: Record<"failed" | "human" | "blocked" | "pending", readonly string[] | undefined>;
  gatesRan: { passed: number; total: number }; latestRunEnd?: EvidenceIdentity;
  approvedResumeRequired: boolean;
  /** I2: CURRENT owed-check debt from the authority this observation supplied; "unknown" when absent or stale. */
  debt: number | "unknown"; outstanding: readonly string[];
  /** Row 581: tasks a task-removed row names — counted in no bucket and never unresolved; their task rows stay. */
  removed?: readonly RemovedTask[];
}
/** The tasks that count as finished: merged by the run, or done by their spec. */
export const finishedTasks = ({ tasks, removed }: Pick<OperatorSnapshot, "tasks" | "removed">): OperatorTask[] =>
  tasks.filter((task) => (task.merged || task.bySpec) && !removed?.some(({ id }) => id === task.id));
/** Row 581: a removed task is its own fact beside the task states, never a task-state value. */
export interface RemovedTask { id: string; cause: string | null; prior: string | null }
/** I2: foldOwedChecks over the complete effective journal, tagged with the journal basis it read. A result
 * whose basis is not the observation's own is stale and counts as unknown debt, never as zero. */
export interface OwedAuthority { basis: string; fold: OwedFold }
interface OperatorSnapshotOptions {
  graph?: RunGraph; definitionGraph?: RunGraph; sequence?: number; observedAt?: number;
  readable?: boolean; graphAvailability?: OperatorSnapshot["graphAvailability"]; daemonDead?: boolean;
  owed?: OwedAuthority; basis?: string;
}
const bucketNames = ["failed", "human", "blocked", "pending"] as const;
const strings = (value: unknown): string[] | undefined => Array.isArray(value) && value.every(v => typeof v === "string") ? [...value] : undefined;
const identity = ({ source, line, id, generation }: EvidenceIdentity): EvidenceIdentity => ({ source, line, id, generation });
const emptyGates = (): Record<string, OperatorGate> => Object.fromEntries(GATE_NAMES.map(g => [g, { state: "not-run" }]));
/** I1: at a terminal boundary nothing will finish a queued or running cell, so it reads unknown (keeping the
 * row that started it); a measured passed/failed cell is never touched. Returns copies. */
const settled = (gates: Record<string, OperatorGate>, settle = true): Record<string, OperatorGate> =>
  Object.fromEntries(Object.entries(gates).map(([g, cell]) => [g, settle && (cell.state === "queued" || cell.state === "running") ? { ...cell, state: "unknown" } : { ...cell }]));
/** Author channels recorded on a task-done row. A row written before authors were recorded carries none and
 * projects nothing (never the dispatch); unattributed preserved work arrives as an explicit "unknown" entry. */
export const doneAuthors = (data: Record<string, unknown>): string[] | undefined => strings(data.authors);
/** The note a status row or board row shows beside the last-dispatched channel when the merged
 * authors are not exactly that channel (a carry-only seat, a mixed subject, or legacy unknown). */
export const authorsNote = (authors: readonly string[] | undefined, channel: string | undefined): string | undefined =>
  authors === undefined || (authors.length === 1 && authors[0] === channel) ? undefined : `authors ${authors.join("+")}`;

/** Incremental pure lifecycle fold. Retains facts per task/gate, never verdict bodies or event history. */
export class OperatorStateFold {
  private tasks = new Map<string, OperatorTask>();
  private start?: OperatorRecord;
  private startEvent?: JournalEvent;
  private rehashes: JournalEvent[] = [];
  private end?: { evidence: EvidenceIdentity; buckets: OperatorSnapshot["buckets"]; tip: OperatorSnapshot["currentTip"] };
  private active = false;
  private testProof?: typeof UNCONFIGURED_PROOF;
  private approved = false;
  private tipFailed = false;
  private lastEventAt?: string;
  private firstEventAt?: string;
  private resumes = 0;
  private escalations = 0;
  private passed = 0;
  private total = 0;
  private removed = new Map<string, RemovedTask>();

  apply(record: OperatorRecord): void {
    const { event: e } = record;
    this.lastEventAt = e.ts;
    this.firstEventAt ??= e.ts;
    if (e.event === "run-resume") this.resumes++;
    if (e.event === "escalation") this.escalations++;
    const ref = identity(record);
    if (e.event === "run-start" || e.event === "run-resume") {
      if (e.event === "run-start" && !this.start) {
        const startEvent = { ...e, data: { graphDefinitionHash: e.data.graphDefinitionHash } };
        this.start = { ...ref, event: startEvent };
        this.startEvent = startEvent;
      }
      this.end = undefined;
      this.testProof = isUnconfiguredProof(e.data.testProof) ? UNCONFIGURED_PROOF : undefined;
      this.active = true;
      this.approved = false;
      this.tipFailed = false;
    }
    if (e.event === "graph-rehash") this.rehashes = [...this.rehashes, { ...e, data: { from: e.data.from, to: e.data.to } }];
    if (e.event === "tip-verify-failed" || (e.event === "tip-verify" && e.data.pass === false)) this.tipFailed = true;
    if (e.event === "run-end") {
      const tip = e.data.tipVerify;
      this.testProof = isUnconfiguredProof(e.data.testProof) ? UNCONFIGURED_PROOF : undefined;
      this.end = {
        evidence: ref,
        buckets: Object.fromEntries(bucketNames.map(k => [k, strings(e.data[k])])) as OperatorSnapshot["buckets"],
        tip: tip === "passed" ? "passed" : tip === "failed" ? "failed" : (this.testProof && typeof e.data.commandFreeTip === "string") || tip === "not required" || tip === "not-required" || tip === "skipped" ? "not required" : "unknown",
      };
      this.active = false;
      this.approved = false;
      for (const t of this.tasks.values()) { t.gates = settled(t.gates); t.gateActivity = undefined; }
      for (const key of bucketNames) for (const id of this.end.buckets[key] ?? []) {
        const task = this.task(id);
        task.state = key;
        task.evidence = ref;
      }
    }
    if (e.event === "gate-result" && e.data.skipped !== true && e.data.disabled !== true && typeof e.data.pass === "boolean") {
      this.total++;
      if (e.data.pass) this.passed++;
    }
    if (!e.taskId) return;
    for (const id of removedTasks([e])) {
      this.removed.set(id, { id, cause: typeof e.data.cause === "string" ? e.data.cause : null, prior: typeof e.data.prior === "string" ? e.data.prior : null });
    }
    const t = this.task(e.taskId);
    t.evidence = ref;
    if (e.event === "task-dispatch") {
      t.state = "running"; t.dispatches++; t.parkKind = undefined; t.bySpec = undefined; t.gates = emptyGates(); t.gateActivity = undefined;
      t.attempt = typeof e.data.attempt === "number" ? e.data.attempt : undefined;
      // These are recorded values only: no guessed directory or universal silence threshold.
      t.path = typeof e.data.worktree === "string" ? e.data.worktree : typeof e.data.cwd === "string" ? e.data.cwd : undefined;
      t.pane = typeof e.data.pane === "string" ? e.data.pane : undefined;
      t.alarmMs = typeof e.data.alarmMs === "number" ? e.data.alarmMs : undefined;
      const a = e.data.assignment as { adapter?: unknown; model?: unknown } | undefined;
      if (a && typeof a.adapter === "string" && typeof a.model === "string") t.channel = `${a.adapter}:${a.model}`;
    }
    if (e.event === "task-done") { t.state = "completed"; t.authors = doneAuthors(e.data); t.bySpec = e.data.source === "spec" ? true : undefined; if (t.bySpec) t.gates = emptyGates(); }
    if (e.event === RESUME_RELEASED_EVENT) { t.state = "pending"; t.parkKind = undefined; t.gateActivity = undefined; t.bySpec = undefined; }
    if (e.event === "merge") { t.state = "merged"; t.merged = true; t.mergeEvidence = ref; t.parkKind = undefined; }
    if (e.event === "task-failed") t.state = "failed";
    if (e.event === "task-human") { t.state = "human"; t.parks++; t.parkKind = typeof e.data.kind === "string" ? e.data.kind : undefined; }
    if (e.event === "task-blocked") t.state = "blocked";
    if (e.event === "task-approved") {
      t.state = "pending"; t.parkKind = undefined; t.gateActivity = undefined; this.approved = !this.active;
      if (e.data.release === "recheck") t.gates = emptyGates();
    }
    if (e.event === "phase-start" && e.data.phase === "gates") t.gateActivity = undefined;
    if (e.event === "suite-wait" || e.event === "host-degraded") {
      // Only this row's attribution is authority. Legacy task-only waits must not borrow a red gate.
      const gate = typeof e.data.gate === "string" && (GATE_NAMES as readonly string[]).includes(e.data.gate) ? e.data.gate : undefined;
      t.gateActivity = { state: "queued", gate, reason: e.event, evidence: ref,
        ...(typeof e.data.count === "number" ? { count: e.data.count } : {}) };
      if (gate) t.gates[gate] = { state: "queued", evidence: ref };
    }
    if (e.event === "suite-admitted") t.gateActivity = undefined;
    if (["task-done", "merge", "task-failed", "task-human", "task-blocked"].includes(e.event)) t.gateActivity = undefined;
    if (["task-failed", "task-human", "task-blocked"].includes(e.event)) t.gates = settled(t.gates);
    const phaseGate = e.event === "phase-start" && typeof e.data.phase === "string"
      ? e.data.phase.startsWith("gate:") ? e.data.phase.slice(5) : e.data.phase === "judge" ? "acceptance" : e.data.phase === "review" ? "review" : undefined
      : undefined;
    const gate = e.data.gate ?? phaseGate;
    if ((e.event === "phase-start" && (phaseGate !== undefined || e.data.gate !== undefined)) || e.event === "gate-start" || e.event === "gate-phase-start") {
      t.gateActivity = { state: "running", evidence: ref };
    }
    if (typeof gate === "string" && (GATE_NAMES as readonly string[]).includes(gate)) {
      if (e.event === "gate-start" || e.event === "gate-phase-start" || e.event === "phase-start") {
        t.gates[gate] = { state: "running", evidence: ref };
        t.gateActivity = { state: "running", gate, evidence: ref };
      }
      if (e.event === "gate-result" && t.gateActivity?.gate === gate) t.gateActivity = undefined;
      if (e.event === "gate-result" && gate === "review") t.reviewRounds++;
      if (e.event === "gate-result") t.gates[gate] = {
        ...(hasUnconfiguredTestProof(e.data) ? { testProof: UNCONFIGURED_PROOF } : {}),
        state: e.data.disabled === true ? "disabled" : e.data.skipped === true ? "not-run" : e.data.pass === true ? "passed" : e.data.pass === false ? "failed" : "unknown", evidence: ref,
      };
    }
  }
  private task(id: string): OperatorTask {
    let t = this.tasks.get(id);
    if (!t) { t = { id, state: "unknown", merged: false, dispatches: 0, reviewRounds: 0, parks: 0, gates: emptyGates() }; this.tasks.set(id, t); }
    return t;
  }
  /** A run-end is the latest lifecycle boundary: the only state whose headline consults owed-check debt. */
  get ended(): boolean { return !!this.end && !this.active; }
  get removedTasks(): RemovedTask[] { return [...this.removed.values()].map(task => ({ ...task })); }

  /** `daemonDead`: this run's lock holder was observed provably dead (lock.ts liveness). It is an observation,
   * not a journal row, so it settles the projection only and the fold keeps no trace of it.
   * `definitionGraph` supplies the comparison identity when status projects a subset of its tasks.
   * `owed`/`basis` (I2): COMPLETE needs a known-empty debt computed over this very journal basis. */
  snapshot({ graph, definitionGraph, sequence = 0, observedAt = Date.now(), readable = true, graphAvailability, daemonDead = false, owed, basis }: OperatorSnapshotOptions = {}): OperatorSnapshot {
    const hash = graph && graphDefinitionHash(definitionGraph ?? graph);
    const comparable = this.comparableTo(hash);
    const ids = comparable ? [...graph!.tasks.map(t => t.id), ...[...this.tasks.keys()].filter(id => !graph!.tasks.some(t => t.id === id))] : [...this.tasks.keys()];
    const tasks = ids.map(id => {
      const t = this.tasks.get(id) ?? { id, state: "unknown" as const, merged: false, dispatches: 0, reviewRounds: 0, parks: 0, gates: emptyGates() };
      return { ...t, title: comparable ? graph!.tasks.find(g => g.id === id)?.title : undefined, gates: settled(t.gates, daemonDead), ...(daemonDead ? { gateActivity: undefined } : {}) };
    });
    const buckets = Object.fromEntries(bucketNames.map(k => [k, this.end?.buckets[k]?.filter(id => !this.removed.has(id))])) as OperatorSnapshot["buckets"];
    // A matching graph contributes planned tasks even when the journal has never named them.
    // Their silence is unknown evidence, not completion. Comparison itself is also required for
    // green: without the recorded graph identity there is no trustworthy planned denominator.
    const merged = tasks.filter(t => t.merged && (!comparable || graph!.tasks.some(g => g.id === t.id))).length;
    const planned = comparable ? graph!.tasks.length : undefined;
    const unresolved = tasks.some(t => !this.removed.has(t.id) && ["unknown", "failed", "human", "blocked", "pending", "running"].includes(t.state));
    const allPlannedDone = comparable && graph!.tasks.every(g => tasks.some(t => t.id === g.id && (t.merged || t.bySpec)));
    const currentTip = this.active ? "pending" : this.tipFailed ? "failed" : this.end?.tip ?? "unknown";
    const current = owed !== undefined && basis !== undefined && owed.basis === basis && owed.fold.known && typeof owed.fold.debt === "number";
    const debt = current ? owed!.fold.debt : "unknown";
    const green = readable && comparable && allPlannedDone && !!this.start && !!this.end && !this.approved && !unresolved
      && (currentTip === "passed" || currentTip === "not required")
      && bucketNames.every(k => buckets[k]?.length === 0) && debt === 0;
    const lifecycle: OperatorSnapshot["lifecycle"] = !readable || !this.start ? "UNKNOWN" : this.active ? "RUNNING" : this.approved ? "APPROVED" : green ? "COMPLETE" : this.end ? "PARTIAL" : "PENDING";
    return {
      sequence, observedAt, lastEventAt: this.lastEventAt, firstEventAt: this.firstEventAt, resumes: this.resumes, escalations: this.escalations, lifecycle,
      label: this.approved ? "approved; resume required" : lifecycle,
      green, currentTip, ...(this.testProof ? { testProof: this.testProof } : {}), graphAvailability, comparable, comparison: comparable ? "matching graph" : "not comparable",
      merged,
      planned, tasks, buckets,
      gatesRan: { passed: this.passed, total: this.total }, latestRunEnd: this.end?.evidence,
      approvedResumeRequired: this.approved,
      debt, outstanding: current ? owed!.fold.outstanding.map(o => `${o.taskId} ${o.gate}`) : [],
      ...(this.removed.size ? { removed: this.removedTasks } : {}),
    };
  }
  private comparableTo(hash: string | undefined): boolean {
    if (!hash) return false;
    // The shared comparator audits the rehash chain; the fold keeps only the rows it reads.
    const events = [this.startEvent, ...this.rehashes].filter((e): e is JournalEvent => e !== undefined);
    return engagementComparable(events, hash).comparable;
  }
}

export function foldOperatorState(events: readonly (JournalEvent | OperatorRecord)[], source = "journal.jsonl"): OperatorStateFold {
  const fold = new OperatorStateFold();
  events.forEach((event, i) => fold.apply(typeof event.event === "object" ? event as OperatorRecord : {
    source, line: i + 1, id: `${source}#L${i + 1}`, event: event as JournalEvent,
  }));
  return fold;
}

/** C1/C6 share this pure reader; callers supply the same observation and journal snapshot. */
export function readOperatorState({ events, source, ...options }: {
  events: readonly (JournalEvent | OperatorRecord)[]; source?: string;
} & OperatorSnapshotOptions): OperatorSnapshot {
  return foldOperatorState(events, source).snapshot(options);
}
