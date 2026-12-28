import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parseArgs } from "node:util";
import { SEAT_MARKER_ENV } from "../../drivers/host-env.js";
import { loadGraph, stateDirName } from "../../graph/graph.js";
import { GATE_NAMES } from "../../graph/schema.js";
import { decisionCommands, permittedDecisionVerbs } from "../../run/decision-verbs.js";
import { classifyJournalCursor, journalPublicationMetadata, effectiveEvents, fatalRunEndCause, parseJournalText, parseRunId, physicalLine, removedTasks, scopeDefinitionHash, supersededByRun, visibleControls, withPhysicalLine, type JournalEvent, type JournalSnapshot } from "../../run/journal.js";
import { DISK_PAUSE } from "../../run/disk-space.js";
import { currentRuntimeStop, currentStop } from "../../run/node-runtime.js";
import { runLockOwner } from "../../run/lock.js";
import { commandHelp, hasHelpFlag } from "../help.js";
import { parkNow } from "../../run/newest-park.js";
import { newestPark, parkToken } from "./approve.js";
import { currentOwed } from "./report.js";
import { daemonLiveness, observedSuccessor, foreignHostText, recordProjection, statusRecord, statusRunInputs, sanitizeTaskText } from "./status.js";
import { StatusSnapshotSchema, type StatusSnapshot } from "./status-snapshot.js";

export type WaitOpts = { now?: () => number; sleep?: (ms: number) => Promise<void>; env?: NodeJS.ProcessEnv };
export type Cause = "run-end" | "park" | "task-failed" | "daemon-death" | typeof DISK_PAUSE | "superseded" | "timeout";
const EXIT = { "run-end": 0, park: 3, "task-failed": 4, "daemon-death": 5, [DISK_PAUSE]: 5, superseded: 5, timeout: 6 } as const;
const causes: Readonly<Record<string, Cause | undefined>> = { "run-end": "run-end", "task-human": "park", "task-failed": "task-failed" };
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** An append-only cursor. A partial UTF-8 character or JSON row survives until the next read. */
export class JournalTail {
  private readonly parsed: JournalEvent[] = [];
  private snapshot?: JournalSnapshot;
  private stage?: Buffer;
  private chunks: Buffer[] = [];
  get events(): JournalEvent[] { return this.snapshot?.events ?? this.parsed; }
  get classifiedRaw(): string { return this.snapshot?.classifiedRaw ?? this.raw; }
  get readable(): boolean {
    return this.snapshot ? this.snapshot.unreadableLines.length === 0
      : this.events.length === this.raw.split("\n").filter((line) => line.trim()).length;
  }
  raw = "";
  private offset = 0;
  private completeLines = 0;
  private pending = "";
  private provisional = false;
  private decoder = new StringDecoder("utf8");
  private identity: ReturnType<typeof fstatSync>;

  constructor(private path: string, private fd: number) {
    this.identity = fstatSync(fd);
    if (!this.identity.isFile()) throw new Error(`unreadable journal: ${path} is not a regular file`);
  }

  get line(): number { return this.completeLines + (this.pending.length ? 1 : 0); }
  get completeEvents(): JournalEvent[] {
    return this.line === this.completeLineCount ? this.events
      : this.events.filter(row => physicalLine([row], 0) <= this.completeLineCount);
  }
  get completeLineCount(): number { return Math.min(this.completeLines, (this.snapshot?.pendingLine ?? Infinity) - 1); }

  read(): JournalEvent[] {
    const before = journalPublicationMetadata(this.path);
    const stat = statSync(this.path);
    if (stat.ino !== this.identity.ino || stat.dev !== this.identity.dev || stat.size < this.offset) {
      throw new Error(`journal replaced or truncated: ${this.path}`);
    }
    const grew = stat.size !== this.offset;
    const priorComplete = this.completeLineCount;
    if (!grew && (before === undefined ? this.stage === undefined : this.stage?.equals(before))) return [];
    if (this.provisional) this.parsed.pop();
    this.provisional = false;
    const fresh: JournalEvent[] = [];
    const parse = (text: string, line: number, complete = true): boolean => {
      const rows = parseJournalText(text);
      if (!rows.length) return false;
      const row = rows[0]!;
      if (row && typeof row === "object") withPhysicalLine(row, line);
      this.parsed.push(row);
      if (complete) fresh.push(row);
      return true;
    };
    while (this.offset < stat.size) {
      const buffer = Buffer.alloc(Math.min(64 * 1024, stat.size - this.offset));
      const bytes = readSync(this.fd, buffer, 0, buffer.length, this.offset);
      if (!bytes) throw new Error(`journal ended during read: ${this.path}`);
      this.offset += bytes;
      const chunk = buffer.subarray(0, bytes);
      this.chunks.push(chunk);
      const text = this.decoder.write(chunk);
      this.raw += text;
      const lines = (this.pending + text).split("\n");
      this.pending = lines.pop()!;
      for (const line of lines) parse(line, ++this.completeLines);
    }
    // Status can describe valid JSON without a newline, but only a completed physical
    // line can wake wait. Retain provisional evidence without consuming that wakeup.
    if (this.pending.length) this.provisional = parse(this.pending, this.completeLines + 1, false);
    const after = journalPublicationMetadata(this.path);
    if (fstatSync(this.fd).size > this.offset) return [...fresh, ...this.read()];
    this.stage = after;
    this.snapshot = classifyJournalCursor(this.path, () => Buffer.concat(this.chunks, this.offset), after,
      this.provisional ? this.parsed.at(-1) : undefined);
    return this.snapshot ? this.events.filter((row) => {
      const line = physicalLine([row], 0);
      return line > priorComplete && line <= this.completeLineCount;
    }) : grew ? fresh : this.events.filter((row) => physicalLine([row], 0) > priorComplete);
  }
}

/** Mutable cursor shared by wait and attached sessions. Only complete physical rows wake it. */
export type WakeCursor = { after?: number; initial?: boolean; misses?: Map<string, string> };
export type Wake = { cause: Exclude<Cause, "timeout">; line: number; supersededBy?: string };

/** Classify the next unconsumed wake, including rows observed by the death-confirmation read.
 * Row order wins over kind; a newly recorded engagement gets its own liveness proof. */
export function classifyWake(tail: JournalTail, cursor: WakeCursor, {
  skipRemovedTasks = false, cwd, runId,
}: { skipRemovedTasks?: boolean; cwd?: string; runId?: string } = {}): Wake | undefined {
  const qualifying = () => {
    // Row 581: read removals over the complete rows in this observation before choosing a wake.
    const removed = skipRemovedTasks ? removedTasks(tail.completeEvents) : undefined;
    return tail.events.find(row => {
      const line = physicalLine([row], 0);
      return line > cursor.after! && line <= tail.completeLineCount && Object.hasOwn(causes, row.event)
        && (row.event === "run-end" || !row.taskId || !removed?.has(row.taskId));
    });
  };
  const newestLifecycle = () => [...tail.events].reverse().find(row => physicalLine([row], 0) <= tail.completeLineCount
    && ["run-start", "run-resume", "run-end"].includes(row.event));
  const wake = (cause: Wake["cause"], line: number): Wake => {
    cursor.after = line;
    cursor.initial = false;
    return { cause, line };
  };
  for (;;) {
    tail.read();
    cursor.after ??= tail.completeLineCount;
    const first = qualifying();
    if (first) return wake(causes[first.event] as Wake["cause"], physicalLine([first], 0));
    const lifecycle = newestLifecycle();
    const recorded = supersededByRun(tail.completeEvents);
    const daemon = !recorded && lifecycle?.event !== "run-end" ? daemonLiveness(tail.completeEvents, cwd, runId) : undefined;
    // A successor can die after its start synced but before it marked this predecessor.
    // Reuse resume's validation. Never reopen the observed journal or spend a scan on a live daemon.
    const supersededBy = recorded ?? (cwd && runId
      ? observedSuccessor(cwd, runId, tail.completeEvents, daemon?.state === "alive", cursor.misses ??= new Map()) : undefined);
    if (!supersededBy && cursor.initial !== false && lifecycle?.event === "run-end") return wake("run-end", physicalLine([lifecycle], 0));
    if (supersededBy || daemon?.state === "dead") {
      // A dying daemon can append after the tick's stat. Never decide from that stale batch.
      tail.read();
      const final = qualifying();
      if (final) return wake(causes[final.event] as Wake["cause"], physicalLine([final], 0));
      const settledLifecycle = newestLifecycle();
      if (settledLifecycle !== lifecycle) {
        if (settledLifecycle?.event === "run-end") return wake("run-end", physicalLine([settledLifecycle], 0));
        continue;
      }
      const by = supersededByRun(tail.completeEvents) ?? supersededBy;
      if (by) return { ...wake("superseded", tail.completeLineCount), supersededBy: by };
      const stop = currentStop(tail.completeEvents);
      if (stop?.event === DISK_PAUSE) return wake(DISK_PAUSE, physicalLine(tail.completeEvents, stop.index));
      return wake("daemon-death", tail.line);
    }
    cursor.after = tail.completeLineCount;
    cursor.initial = false;
    return undefined;
  }
}

/** Use the status authorities on the cursor's observation, without reopening or reparsing its journal. */
function snapshot(cwd: string, runId: string, tail: JournalTail, observedAt: number, by?: string): StatusSnapshot {
  const loaded = loadGraph(cwd);
  const history = effectiveEvents(tail.events);
  const liveness = by ? "unknown" : daemonLiveness(history, cwd, runId).state;
  const supersededBy = by ?? observedSuccessor(cwd, runId, tail.completeEvents, liveness === "alive");
  const daemon = supersededBy ? "unknown" : liveness;
  const source = join(cwd, stateDirName(cwd), "runs", runId, "journal.jsonl");
  const basis = createHash("sha256").update(tail.raw).digest("hex");
  const readable = tail.readable;
  const fold = currentOwed(history, cwd);
  const original = statusRecord(runId, loaded, {
    raw: tail.raw, classifiedRaw: tail.classifiedRaw, events: tail.events, unreadableLines: readable ? [] : [tail.line],
  });
  const { graph, record, removed, operator: operatorFold } = statusRunInputs(loaded, original, source);
  const events = record.events === tail.events ? history : effectiveEvents(record.events);
  const operator = operatorFold.snapshot({ graph, definitionGraph: loaded, sequence: tail.line, observedAt, readable,
    daemonDead: !!supersededBy || daemon === "dead", owed: { basis, fold }, basis });
  const states = new Map(operator.tasks.map(task => [task.id, task]));
  const { summaries } = recordProjection(record, graph, () => !supersededBy && daemon !== "dead", supersededBy);
  const decisions = supersededBy ? [] : graph.tasks.flatMap(task => {
    const newest = states.get(task.id)?.state === "human" ? newestPark(events, task.id) : undefined;
    const park = newest && parkNow(newest, task);
    return park ? [{ taskId: task.id, definition: scopeDefinitionHash(task), park, verbs: permittedDecisionVerbs(park), ...decisionCommands(runId, task.id, park) }] : [];
  });
  const parks = decisions.map(({ taskId, definition, park, commands, noDecision }) => ({
    taskId, kind: park.kind ?? null, reason: park.reason ?? null, token: parkToken(park) ?? null,
    commands: [...commands], noDecision, definition,
  }));
  let approvalWindow: StatusSnapshot["approvalWindow"] = null;
  for (const row of events) {
    if (row.event === "approval-window-start") {
      const ms = row.data.windowMs;
      const opens = Date.parse(row.ts);
      approvalWindow = typeof ms === "number" && Number.isFinite(ms) && ms >= 0 && Number.isFinite(opens)
        && Array.isArray(row.data.parked) && row.data.parked.every(id => typeof id === "string")
        ? { opensAt: row.ts, closesAt: new Date(opens + ms).toISOString(), parked: row.data.parked } : null;
    } else if (["approval-window-expired", "task-approved", "task-dispatch", "run-end", "run-start", "run-resume"].includes(row.event)) approvalWindow = null;
  }
  const last = (own: JournalEvent[], name: string) => [...own].reverse().find(row => row.event === name);
  const stop = supersededBy ? undefined : currentRuntimeStop(events);
  return StatusSnapshotSchema.parse({
    version: 1, runId, sequence: tail.line, observedAt: new Date(observedAt).toISOString(), daemon, lifecycle: supersededBy || stop !== undefined ? "PARTIAL" : operator.lifecycle,
    ...(stop === undefined ? {} : { runtimeStop: sanitizeTaskText(stop) }),
    ...(supersededBy ? { supersededBy } : {}),
    verdict: {
      green: !supersededBy && stop === undefined && operator.green, fatal: fatalRunEndCause(history) !== undefined, currentTip: operator.currentTip,
      buckets: Object.fromEntries(Object.entries(operator.buckets).map(([key, ids]) => [key, ids ?? null])),
      outstanding: !readable ? { known: false, reason: "complete journal holds an invalid line" }
        : operator.debt === "unknown" ? { known: false, reason: fold.unknown.map(item => item.reason).join("; ") || "current owed checks unknown" }
          : { known: true, debt: operator.debt, checks: operator.outstanding },
    }, approvalWindow: supersededBy || stop !== undefined ? null : approvalWindow, parks, comparable: record.comparable,
    tasks: graph.tasks.map(task => {
      const own = events.filter(row => row.taskId === task.id);
      const dispatch = last(own, "task-dispatch");
      const repair = last(own, "repair-attempt");
      const assignment = dispatch?.data.assignment as Record<string, unknown> | undefined;
      const acceptance = [...own].reverse().find(row => row.event === "gate-result" && row.data.gate === "acceptance");
      const invocations = acceptance?.data.invocations;
      const judge = Array.isArray(invocations) ? invocations.at(-1)?.channel : undefined;
      const reviewer = [...own].reverse().find(row => row.event === "gate-result" && row.data.gate === "review")?.data.reviewer;
      const summary = summaries.get(task.id)!;
      return {
        id: task.id, title: task.title, deps: task.deps, state: states.get(task.id)?.state ?? "unknown",
        gates: Object.fromEntries(GATE_NAMES.map(name => [name, states.get(task.id)?.gates[name]?.state ?? "unknown"])),
        tries: { round: Number.isInteger(dispatch?.data.attempt) ? Number(dispatch!.data.attempt) + 1 : null,
          budget: Number.isInteger(repair?.data.of) ? Number(repair!.data.of) + 1 : 3,
          launches: own.filter(row => row.event === "worker-launch").length },
        seats: { worker: typeof assignment?.adapter === "string" && typeof assignment.model === "string" ? `${assignment.adapter}:${assignment.model}` : null,
          judge: typeof judge === "string" ? judge : null, reviewer: typeof reviewer === "string" ? reviewer : null },
        startedAt: own.find(row => row.event === "task-dispatch")?.ts ?? null, endedAt: last(own, "merge")?.ts ?? null,
        now: { phase: summary.phase, since: summary.lastEvidenceAt, blocker: summary.blocker?.kind ?? null, nextAction: summary.blocker?.nextAction ?? null },
      };
    }),
    ...(removed.length ? { removed } : {}),
  });
}

export async function wait(argv: string[], cwd = process.cwd(), opts: WaitOpts = {}): Promise<{ out: string; code: number }> {
  if (hasHelpFlag(argv)) return { out: commandHelp("wait"), code: 0 };
  // Queue row 371 (D-2186): a seat (judge, review, consult, scope) never waits on a run. A seat session's SessionStart
  // hook waiting on the live run held the seat open while the run waited on the seat. Decided before any other flag is
  // parsed, before the lock or journal is opened and before any sleep; a blank marker is absent (an operator still waits).
  const seat = (opts.env ?? process.env)[SEAT_MARKER_ENV];
  if (seat?.trim()) {
    const end = argv.indexOf("--"); // as hasHelpFlag: nothing after a terminator is a flag
    return { code: 8, out: (end < 0 ? argv : argv.slice(0, end)).includes("--json") ? JSON.stringify({ cause: "seat", seat })
      : visibleControls(`tickmarkr wait: this process is a tickmarkr seat (${SEAT_MARKER_ENV}=${seat}); a seat never waits on a run`) };
  }
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    after: { type: "string" }, timeout: { type: "string" }, json: { type: "boolean" },
  } });
  if (positionals.length > 1) throw new Error("expected at most one run id");
  const after = values.after === undefined ? undefined : Number(values.after);
  if (values.after !== undefined && (!/^\d+$/u.test(values.after) || !Number.isSafeInteger(after))) throw new Error("--after requires a nonnegative journal line");
  let timeout = Infinity;
  if (values.timeout !== undefined) {
    const match = /^(\d+)([smh])$/u.exec(values.timeout);
    if (!match) throw new Error("--timeout requires a duration such as 30s, 5m or 1h");
    timeout = Number(match[1]) * ({ s: 1000, m: 60_000, h: 3_600_000 }[match[2]!]!);
    if (!Number.isSafeInteger(timeout)) throw new Error("--timeout is too large");
  }
  const now = opts.now ?? Date.now;
  const deadline = now() + timeout;
  const owner = positionals.length ? undefined : runLockOwner(cwd);
  const selected = positionals[0] ?? (owner?.live ? owner.runId : undefined);
  if (owner?.unverified) return { out: "tickmarkr wait: graph lock belongs to another or unverifiable host — name the run and use --timeout", code: 7 };
  if (!selected) return { out: "tickmarkr wait: no live run holds the graph lock", code: 7 };
  const runId = parseRunId(selected);
  const path = join(cwd, stateDirName(cwd), "runs", runId, "journal.jsonl");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const tail = new JournalTail(path, fd);
    const finish = (cause: Cause, line: number, by?: string) => {
      const state = snapshot(cwd, runId, tail, now(), by);
      const verdict = state.verdict;
      return { code: EXIT[cause], out: values.json ? JSON.stringify({ cause, line, snapshot: state }) : [
        `tickmarkr wait ${runId}: ${cause} at journal line ${line}`,
        ...(state.runtimeStop ? [state.runtimeStop] : []),
        ...(state.supersededBy ? ["superseded by " + state.supersededBy] : []),
        `green ${verdict.green}; fatal ${verdict.fatal}; current tip ${verdict.currentTip}`,
        ...Object.entries(verdict.buckets).map(([name, ids]) => `${name}: ${ids === null ? "unknown" : ids.length ? ids.join(", ") : "0"}`),
        `outstanding: ${verdict.outstanding.known ? verdict.outstanding.debt : `unknown (${verdict.outstanding.reason})`}`,
        ...state.parks.flatMap(park => [`park ${park.taskId}: ${park.kind ?? "unknown"}${park.reason ? ` — ${park.reason}` : ""}`,
          ...park.commands.map(command => command.command), ...(park.noDecision ? [park.noDecision] : [])]),
      ].map(visibleControls).join("\n") };
    };
    const cursor: WakeCursor = { after };
    let noted = -1;
    for (;;) {
      const wake = classifyWake(tail, cursor, { skipRemovedTasks: true, cwd, runId });
      if (wake) return finish(wake.cause, wake.line, wake.supersededBy);
      // Say on stderr, once per daemon, that its death cannot end this wait. A later start or resume can name a new one.
      const daemon = daemonLiveness(tail.completeEvents, cwd, runId);
      // Two daemons can share a pid and hostname (containers), so the start row is the key, not the pid.
      const started = tail.events.filter(row => row.event === "run-start" || row.event === "run-resume").length;
      if (daemon.state === "unknown" && daemon.pid !== undefined && started !== noted) {
        noted = started;
        console.error(`tickmarkr wait: ${runId} ${foreignHostText(daemon) ?? "has no verifiable host"}; a stopped daemon cannot be detected here — use --timeout`);
      }
      if (now() >= deadline) return finish("timeout", tail.line);
      await (opts.sleep ?? sleep)(1000);
    }
  } finally { closeSync(fd); }
}
