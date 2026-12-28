import { gateDeclined } from "../report/bundle.js";
import type { JournalEvent } from "./journal.js";

/**
 * OBS-1201: where a run's wall time went. Every instant of the engagement window lands in exactly ONE
 * bucket — the first of WALL_PRIORITY with a span covering it — and what no span covers is residual,
 * so the exposed buckets always sum to the wall. Task-time sums every span as recorded, so concurrent
 * work (two workers, four suites waiting on one lease) stays visible without inflating the wall.
 *
 * Only journaled observations become spans: a fresh gate row's measured duration less the matched
 * suite waits inside it, a worker launch matched to its result, a suite wait matched to its admission,
 * a merged candidate's job, the final check's commands, a wait for the starting test run or for the operator,
 * a recorded host sleep, and the gap a restart left between one engagement's last row and the next run-resume.
 * A semantic gate's row names its model calls in order: the last one gave the verdict, so every earlier one —
 * and the last one too when the row has no verdict — is time spent on an attempt that decided nothing
 * (TIMING-REPORT-ATTRIBUTION-2360: four timed-out reviews were 76 minutes nobody could see). A copy of
 * evidence — a cache reuse, a journal replay, a row naming an invocation already counted — never adds
 * a span; a reused full suite's row still times the fresh screen it carries. A row without a duration, a launch, wait or gate start with no matching end, and one cut by
 * a restart are counted, never timed. Residual
 * is unattributed time, not a claim of idleness. Pure: journal rows in, numbers out.
 */
export const WALL_PRIORITY = ["interruption", "host-sleep", "test", "acceptance", "judge", "review", "worker", "queue",
  "no-verdict", "other-gate", "baseline-wait", "operator-wait"] as const;
export type WallBucket = (typeof WALL_PRIORITY)[number];
/** Named only when they hold something: most runs never sleep, lose a verdict or wait. */
const OCCASIONAL = new Set<WallBucket>(["host-sleep", "judge", "no-verdict", "baseline-wait", "operator-wait"]);

type PerBucket = Record<WallBucket, number>;

export interface WallBudget {
  wallMs: number;
  exposedMs: PerBucket;
  residualMs: number;
  taskMs: PerBucket;
  /** Gate-result rows by provenance. A declined gate never ran and is none of these. */
  evidence: { fresh: number; replay: number; reuse: number; unknown: number; noVerdict: number };
  /** Evidence that exists but carries no timing: rows without a duration, unmatched and interrupted starts. */
  untimed: Record<WallBucket, { unknown: number; unmatched: number; interrupted: number }>;
  /** Full runs of the test command inside the window, retries, candidates and final checks included, beside the tasks merged. */
  fullTests: { runs: number; final: number; merged: number };
}

const perBucket = (): PerBucket =>
  Object.fromEntries(WALL_PRIORITY.map((bucket) => [bucket, 0])) as PerBucket;

const at = (e: JournalEvent): number => Date.parse(e.ts);
const measured = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

const bucketOf = (gate: string): WallBucket =>
  gate === "test" || gate === "acceptance" || gate === "review" ? gate : "other-gate";

/** The model calls one semantic gate row measured, in dispatch order. */
const invocationsOf = (data: Record<string, unknown>) =>
  (Array.isArray(data.invocations) ? data.invocations as Array<{ channel?: unknown; durationMs?: unknown } | null> : [])
    .flatMap((call) => measured(call?.durationMs) ? [{ ms: call.durationMs, channel: call.channel }] : []);

// Rows another process writes around a restart — the operator's approval, the resuming daemon's
// reclaim and rehash audit — so the prior engagement's own last row is the one before them.
// ponytail: a closed list; a new out-of-engagement writer lengthens the interruption it precedes.
const OUTSIDE_ENGAGEMENT = new Set(["task-approved", "concurrency-set", "graph-rehash", "lock-reclaimed", "superseded", "worktree-removed", "worktree-removal-failed"]);
const outsideEngagement = (e: JournalEvent): boolean =>
  OUTSIDE_ENGAGEMENT.has(e.event) || (e.event === "worktree-preserved" && e.data.by !== undefined)
  || (e.event === "exit-cause" && e.data.cause === "unclean");

const WORKER_END = new Set(["worker-result", "worker-dead", "worker-hard-timeout"]);

const invocationOf = (data: Record<string, unknown>): string | undefined => {
  if (typeof data.nonce === "string") return data.nonce;
  const receipt = data.evidenceReceipt as { invocationId?: unknown } | undefined;
  return typeof receipt?.invocationId === "string" ? receipt.invocationId : undefined;
};

/** One full run of the test command, by the rows that record a finished execution: a gate's, a candidate's or a retry's. */
const fullTestRun = (data: Record<string, unknown>): boolean =>
  data.gate === "test" && data.reused !== true && data.replayedFromAttempt === undefined
  && data.testExecution !== "reused"
  && (data.fullSuite === true || (data.fullSuite === undefined && data.selectedTests === undefined));

type StartReceipt = { nonce?: unknown; termination?: { kind?: unknown } } | null;
const receiptsIn = (data: Record<string, unknown>) => (Array.isArray(data.evidenceReceipts) ? data.evidenceReceipts : []) as StartReceipt[];
const listing = (receipt: StartReceipt) => String(receipt?.nonce).endsWith("-listing");
/** Commands behind one row that really started, listings apart. */
const startedIn = (data: Record<string, unknown>): number =>
  receiptsIn(data).filter((receipt) => receipt && !listing(receipt) && receipt.termination?.kind !== "not-started").length;

/** How often the test command ran behind one settled row. Outside a manifested run every receipt is one start of it. A
 * manifested run also has receipts for its listing and for files it had to finish, so its row says a rerun in words: a
 * second one only when the first got past its listing. */
const executionsIn = (data: Record<string, unknown>, rerun = false): number => {
  const receipts = receiptsIn(data);
  const started = startedIn(data);
  if (receipts.length && (!started || !receipts.some(listing))) return started;
  if (!receipts.length && (data.evidenceAbsence !== undefined || data.testExecution === "unexecuted")) return 0;
  const twice = rerun || data.runnerInfraRerun !== undefined || data.hostStarvedRerun !== undefined
    || (typeof data.details === "string" && data.details.includes("runner-infra rerun after waiting"));
  return twice && (!receipts.length || started > 1) ? 2 : 1;
};

/** Undefined when the journal names no measurable window (no run-start, or unreadable timestamps). */
export function wallBudget(events: readonly JournalEvent[]): WallBudget | undefined {
  const first = events.findIndex((e) => e.event === "run-start");
  if (first < 0) return undefined;
  const lastOf = (event: string) => events.map((e) => e.event).lastIndexOf(event);
  const lastEnd = lastOf("run-end");
  const lastResume = lastOf("run-resume");
  const from = at(events[first]!);
  // Queue row 240 (D-2138): cleanup by another daemon cannot lengthen an open or crashed engagement.
  let newestInside = events.length - 1;
  while (newestInside > first && outsideEngagement(events[newestInside]!)) newestInside--;
  const to = at(events[lastEnd > lastResume ? lastEnd : newestInside]!);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return undefined;

  const spans: Array<{ bucket: WallBucket; from: number; to: number }> = [];
  const span = (bucket: WallBucket, a: number, b: number) => {
    const s = Math.max(a, from);
    const t = Math.min(b, to);
    if (Number.isFinite(s) && Number.isFinite(t) && t > s) spans.push({ bucket, from: s, to: t });
  };
  const evidence = { fresh: 0, replay: 0, reuse: 0, unknown: 0, noVerdict: 0 };
  const fullTests = { runs: 0, final: 0, merged: 0 };
  const mergedTasks = new Set<string>();
  // One host sleep is recorded once per clock that sat through it, so the records are merged before they are summed. A
  // clock only knows how much it missed since it last looked; the kernel knows when, so its record replaces the clock's.
  const sleeps: Array<[number, number]> = [];
  const missed: Array<{ from: number; to: number; ms: number }> = [];
  const baselineWaits = new Map<string, number>();
  let operatorWait: number | undefined;
  let tipStart: number | undefined;
  const untimed = Object.fromEntries(WALL_PRIORITY.map((bucket) => [bucket, { unknown: 0, unmatched: 0, interrupted: 0 }])) as WallBudget["untimed"];
  const counted = new Set<string>();
  // A gate row is journaled when its whole round settles (acceptance, review and test often share one
  // timestamp), so its measured duration is anchored at the gate's FIRST phase-start in the round.
  const gateStarts = new Map<string, Map<string, number>>();
  const workers = new Map<string, number>();
  // A dispatch that never journals a launch (every pre-launch-row journal) ran a worker nobody timed.
  const dispatched = new Set<string>();
  // A wait is owned by the gate whose command was admitted (the daemon names it when the phase is
  // unambiguous; a parallel sibling leaves it absent). Its measurement started before admission, so
  // a matched wait inside that gate's own span is queue, not service, and is cut out before priority
  // applies. Sibling gates keep executing through it, so nothing is cut from them. A wait naming no
  // gate belongs to the suite lease: the test gate's, unless only acceptance is open to have asked for it
  // (its named tests take the same lease, and the review beside it runs no command of its own).
  const owner = (task: string, gate: unknown) => {
    const open = gateStarts.get(task);
    return `${task}\0${typeof gate === "string" ? gate : open?.has("acceptance") && !open.has("test") ? "acceptance" : "test"}`;
  };
  const waits = new Map<string, number>();
  const queued = new Map<string, Array<[number, number]>>();
  const admit = (task: string, gate: unknown, ts: number) => {
    const key = owner(task, gate);
    const opened = waits.get(key);
    if (opened === undefined) return;
    span("queue", opened, ts);
    // One open wait per owner, closed in journal order: the list stays sorted and non-overlapping.
    // Appended in place: a copy per close made a run with n waits cost O(n^2) (ANL-022 §3 T1 #5).
    const list = queued.get(key);
    if (list) list.push([opened, ts]);
    else queued.set(key, [[opened, ts]]);
    waits.delete(key);
  };
  const service = (gate: string, task: string, a: number, b: number, bucket = bucketOf(gate)) => {
    // One linear sweep over the sorted waits; span() drops any empty or inverted piece.
    let cursor = a;
    for (const [ws, we] of queued.get(owner(task, gate)) ?? []) {
      if (we <= cursor || ws >= b) continue;
      span(bucket, cursor, ws);
      cursor = Math.max(cursor, we);
    }
    span(bucket, cursor, b);
  };
  /** `ms` of measured work that ended by `b`, laid backwards around the waits of its own gate; returns where it began. */
  const endingBy = (gate: string, task: string, floor: number, b: number, ms: number, bucket: WallBucket): number => {
    const own = queued.get(owner(task, gate)) ?? [];
    let end = b;
    let left = ms;
    for (let i = own.length - 1; i >= 0 && left > 0 && end > floor; i--) {
      const [ws, we] = own[i]!;
      if (we <= end - left) break;
      if (ws >= end) continue;
      const start = Math.min(Math.max(we, floor), end);
      span(bucket, start, end);
      left -= end - start;
      end = Math.max(ws, floor);
    }
    const start = Math.max(floor, end - left);
    if (left > 0) span(bucket, start, end);
    return left > 0 ? start : end;
  };
  // The model calls end the gate, in order; what comes before them is the gate's own work (acceptance runs its named
  // tests first). A row without a verdict bought no decision with any of them. Otherwise the last call decided, and so
  // did the one before it when a second judge was asked to confirm the first: every earlier one was thrown away. A
  // dispute is a readable ruling even when the second judge's answer to it was not, or when that judge never started
  // because a command check failed on the way. A command check that failed settled the row without any judge.
  const semantic = (data: Record<string, unknown>, task: string, a: number, b: number) => {
    const gate = data.gate as string;
    const calls = invocationsOf(data);
    const dispute = (data.judgeDisagreement ?? data.adjudication) as { adjudicator?: unknown; outcome?: unknown } | undefined;
    const channel = calls.at(-1)?.channel;
    const adjudicated = dispute?.adjudicator !== undefined && (channel === undefined || channel === dispute.adjudicator);
    const unread = adjudicated && String(dispute.outcome).includes("no readable verdict");
    const undecided = data.noVerdict === true
      || (data.judgment === undefined && !dispute && (data.infra === true || (Array.isArray(data.oracles) && data.oracles.length > 0)));
    let end = b;
    for (let i = calls.length - 1; i >= 0 && end > a; i--) {
      const last = i === calls.length - 1;
      const decided = !undecided && (last ? !unread : adjudicated && i === calls.length - 2);
      end = endingBy(gate, task, a, end, calls[i]!.ms, !decided ? "no-verdict" : gate === "acceptance" ? "judge" : "review");
    }
    service(gate, task, a, end, data.noVerdict === true && !calls.length ? "no-verdict" : bucketOf(gate));
  };
  // A merged candidate's row comes after its whole job, but each command's start is on record: its tests ended no later
  // than the next other command began. Returns where the job stood before them; what surrounds them is other work.
  const candidateTests = new Map<string, { began: boolean; ended?: number }>();
  const candidateJob = (task: string, opened: number | undefined, ts: number, ms: number) => {
    const ended = Math.min(candidateTests.get(task)?.ended ?? ts, ts);
    const began = endingBy("test", task, opened ?? 0, ended, ms, "test");
    if (opened !== undefined) service("test", task, opened, began, "other-gate");
    service("test", task, ended, ts, "other-gate");
    candidateTests.delete(task);
  };
  // Tasks whose test gate said it is running its command a second time; the row it settles into names one result.
  const remeasured = new Set<string>();
  /** The final check whose first fresh row is at `first`: its commands ran one after the other, in the order of their
   * rows. Records from before 2.40.0 do not say how long each took, so the whole check goes to its tests if it ran any. */
  const finalCheck = (first: number, start: number, end: number) => {
    const rows: Array<Record<string, unknown>> = [];
    for (const row of events.slice(first)) {
      if (row.event === "tip-verify-start") break;
      if ((row.event === "tip-verify" || row.event === "tip-verify-failed") && row.data.cached !== true) rows.push(row.data);
    }
    const tested = (row: Record<string, unknown>) => row.gate === "test" && executionsIn(row) > 0;
    // A refusal of the checkout itself adds a row that ran nothing.
    if (!rows.some((row) => measured(row.durationMs))) return span(rows.some(tested) ? "test" : "other-gate", start, end);
    let cursor = start;
    for (const row of rows) {
      if (!measured(row.durationMs)) continue;
      const next = Math.min(end, cursor + row.durationMs);
      span(tested(row) ? "test" : "other-gate", cursor, next);
      cursor = next;
    }
    span("other-gate", cursor, end);
  };
  const closeOperatorWait = (ts: number) => {
    if (operatorWait !== undefined) span("operator-wait", operatorWait, ts);
    operatorWait = undefined;
  };
  // A gate that started and never journaled its result is evidence without timing, never a zero.
  const untimedStarts = (starts: Map<string, number> | undefined, kind: "unmatched" | "interrupted") => {
    for (const gate of starts?.keys() ?? []) untimed[bucketOf(gate)][kind]++;
  };

  for (let i = first + 1; i < events.length; i++) {
    const e = events[i]!;
    const task = e.taskId ?? "";
    const ts = at(e);
    switch (e.event) {
      case "run-resume": {
        let last = i - 1;
        while (last > first && outsideEngagement(events[last]!)) last--;
        span("interruption", at(events[last]!), ts);
        untimed.worker.interrupted += workers.size;
        untimed.worker.unknown += dispatched.size;
        untimed.queue.interrupted += waits.size;
        for (const starts of gateStarts.values()) untimedStarts(starts, "interrupted");
        if (tipStart !== undefined) untimed.test.interrupted++;
        untimed["baseline-wait"].interrupted += baselineWaits.size;
        closeOperatorWait(at(events[last]!));
        tipStart = undefined;
        baselineWaits.clear();
        workers.clear();
        dispatched.clear();
        waits.clear();
        gateStarts.clear();
        remeasured.clear();
        candidateTests.clear();
        break;
      }
      case "phase-start": {
        if (baselineWaits.has(task)) {
          span("baseline-wait", baselineWaits.get(task)!, ts);
          baselineWaits.delete(task);
        }
        if (e.data.phase === "gates") {
          untimedStarts(gateStarts.get(task), "unmatched");
          gateStarts.delete(task);
        }
        else if (typeof e.data.gate === "string") {
          const starts = gateStarts.get(task) ?? new Map<string, number>();
          if (!starts.has(e.data.gate)) starts.set(e.data.gate, ts);
          gateStarts.set(task, starts);
        }
        if (e.data.admitted === true) admit(task, e.data.gate, ts);
        break;
      }
      case "baseline-wait":
        if (!baselineWaits.has(task)) baselineWaits.set(task, ts);
        break;
      case "host-suspend":
        if (measured(e.data.to) && measured(e.data.subtractedMs)) {
          missed.push({ from: measured(e.data.from) ? e.data.from : e.data.to - e.data.subtractedMs, to: e.data.to, ms: e.data.subtractedMs });
        }
        break;
      // The same sleep, as the kernel recorded it while no command was there to notice.
      case "host-slept":
        if (measured(e.data.start) && measured(e.data.wake)) sleeps.push([e.data.start, e.data.wake]);
        break;
      case "approval-window-start":
        operatorWait ??= ts;
        break;
      case "task-approved":
      case "approval-window-expired":
      case "run-end":
        closeOperatorWait(ts);
        break;
      case "merge":
        mergedTasks.add(task);
        break;
      case "candidate-job-observed": {
        // A candidate job that decided nothing, or failed in a way that funds its one retry, writes no gate row.
        const checks = Array.isArray(e.data.gates) ? e.data.gates as Array<{ gate?: unknown; meta?: { durationMs?: unknown } }> : [];
        const test = checks.find((row) => row.gate === "test");
        const ran = test ? executionsIn({ ...test.meta, ...test }) : 0;
        if (!test || !ran) {
          // It stopped before its tests, at a build or lint that took its own time.
          const ms = checks.reduce((sum, row) => sum + (measured(row.meta?.durationMs) ? row.meta.durationMs : 0), 0);
          endingBy("test", task, gateStarts.get(task)?.get("test") ?? 0, ts, ms, "other-gate");
          break;
        }
        fullTests.runs += ran;
        if (measured(test.meta?.durationMs)) {
          candidateJob(task, gateStarts.get(task)?.get("test"), ts, test.meta.durationMs);
        } else untimed.test.unknown++;
        // The one retry is a job of its own: it starts here, not where the first one did.
        if (gateStarts.get(task)?.has("test")) gateStarts.get(task)!.set("test", ts);
        break;
      }
      case "stack-job-start":
        candidateTests.set(task, { began: false });
        break;
      case "stack-invocation": {
        const job = candidateTests.get(task);
        if (!job) break;
        if ((e.data.opening as { gate?: unknown } | undefined)?.gate === "test") candidateTests.set(task, { began: true });
        else if (job.began) job.ended ??= ts;
        break;
      }
      case "tip-verify-start":
        tipStart = ts;
        break;
      case "tip-verify":
      case "tip-verify-failed": {
        // Every row of one final check is written when the whole battery ends, so the first fresh one times it all.
        if (e.data.cached === true) break;
        if (e.data.gate === "test") { const ran = executionsIn(e.data); fullTests.runs += ran; fullTests.final += ran; }
        if (tipStart !== undefined) finalCheck(i, tipStart, ts);
        tipStart = undefined;
        break;
      }
      case "tip-verify-cached":
        tipStart = undefined;
        break;
      case "test-rerun-admitted":
        remeasured.add(task);
        break;
      case "suite-admitted":
        admit(task, undefined, ts);
        break;
      case "suite-wait":
        // Repeated rows while a wait is open re-report its count; they do not open a second wait.
        if (!waits.has(owner(task, e.data.gate))) waits.set(owner(task, e.data.gate), ts);
        break;
      case "task-dispatch":
        if (dispatched.has(task)) untimed.worker.unknown++;
        dispatched.add(task);
        break;
      case "worker-launch":
        if (workers.has(task)) untimed.worker.unmatched++;
        workers.set(task, ts);
        dispatched.delete(task);
        break;
      case "gate-provisioned":
        if (measured(e.data.durationMs)) service(typeof e.data.gate === "string" ? e.data.gate : "build", task, ts - e.data.durationMs, ts);
        break;
      case "gate-result": {
        const gate = e.data.gate;
        if (typeof gate !== "string") break;
        const anchor = gateStarts.get(task)?.get(gate);
        gateStarts.get(task)?.delete(gate);
        // A gate that declined never ran; one whose seat ran and returned no verdict did, and its time was spent.
        const spent = e.data.noVerdict === true && measured(e.data.durationMs);
        // A test run that was set aside did run: its green no longer describes the checkout, or it broke off without a verdict.
        const superseded = gate === "test" && e.data.reused !== true && (e.data.staleProof === true || startedIn(e.data) > 0);
        // So did a judge whose ruling had to wait for something else.
        const heard = (gate === "acceptance" || gate === "review") && measured(e.data.durationMs) && invocationsOf(e.data).length > 0;
        if (gateDeclined(e.data) && !spent && !superseded && !heard) break;
        const bucket = bucketOf(gate);
        const invocation = invocationOf(e.data);
        const identity = invocation === undefined ? undefined : `${gate}\0${invocation}`;
        if (e.data.reused === true) {
          evidence.reuse++;
          // A held screen runs fresh before its full suite is carried from the cache, and the one
          // merge-candidate row holds both: the screen's measured interval is fresh execution, the
          // carried suite adds none. A replay's copy is not a measurement of this attempt.
          const screen = e.data.fullSuite === true && e.data.replayedFromAttempt === undefined ? e.data.selectedDurationMs : undefined;
          if (!measured(screen) || screen <= 0) break;
          evidence.fresh++;
          const screenFrom = anchor ?? ts - screen;
          service(gate, task, screenFrom, Math.min(screenFrom + screen, ts));
          break;
        }
        if (e.data.replayedFromAttempt !== undefined || (identity !== undefined && counted.has(identity))) { evidence.replay++; break; }
        if (identity !== undefined) counted.add(identity);
        if (fullTestRun(e.data)) fullTests.runs += executionsIn(e.data, remeasured.has(task));
        if (gate === "test") remeasured.delete(task);
        const d = e.data.durationMs;
        if (!measured(d)) { evidence.unknown++; untimed[bucket].unknown++; break; }
        if (spent) evidence.noVerdict++; else evidence.fresh++;
        if (typeof e.data.executionKey === "string" && anchor !== undefined) {
          // A merged candidate's row covers its whole job: checkout, build and lint beside the tests it timed.
          candidateJob(task, anchor, ts, d);
          break;
        }
        if (gate === "acceptance" || gate === "review") {
          const start = anchor ?? ts - d;
          semantic(e.data, task, start, anchor === undefined ? ts : Math.min(start + d, ts));
          break;
        }
        const full = e.data.fullSuite === true && measured(e.data.fullDurationMs) && measured(e.data.selectedDurationMs);
        if (anchor === undefined) service(gate, task, ts - d, ts);
        else if (full) {
          // The full suite ends at the row; the selected run began at the gate's first phase-start.
          const fullFrom = ts - (e.data.fullDurationMs as number);
          service(gate, task, anchor, Math.min(anchor + (e.data.selectedDurationMs as number), fullFrom));
          service(gate, task, fullFrom, ts);
        } else service(gate, task, anchor, Math.min(anchor + d, ts));
        break;
      }
      default:
        if (WORKER_END.has(e.event) && workers.has(task)) {
          span("worker", workers.get(task)!, ts);
          workers.delete(task);
        }
    }
  }
  untimed.worker.unmatched += workers.size;
  untimed.worker.unknown += dispatched.size;
  untimed.queue.unmatched += waits.size;
  untimed["baseline-wait"].unmatched += baselineWaits.size;
  if (tipStart !== undefined) untimed.test.unmatched++;
  if (operatorWait !== undefined) closeOperatorWait(to);
  fullTests.merged = mergedTasks.size;
  const kernel = sleeps.slice();
  for (const { from: a, to: b, ms } of missed) {
    const known = kernel.reduce((sum, [s, w]) => sum + Math.max(0, Math.min(w, b) - Math.max(s, a)), 0);
    if (known < ms - 1_000) sleeps.push([b - ms, b]);
  }
  let slept = -Infinity;
  for (const [a, b] of sleeps.sort((x, y) => x[0] - y[0])) {
    span("host-sleep", Math.max(a, slept), b);
    slept = Math.max(slept, b);
  }
  for (const starts of gateStarts.values()) untimedStarts(starts, "unmatched");

  const taskMs = perBucket();
  for (const s of spans) taskMs[s.bucket] += s.to - s.from;
  // One sweep over span edges: each segment goes to the highest-priority bucket still open over it.
  const rank = (bucket: WallBucket) => WALL_PRIORITY.indexOf(bucket);
  const edges = spans.flatMap((s) => [[s.from, rank(s.bucket), 1], [s.to, rank(s.bucket), -1]] as const)
    .sort((a, b) => a[0] - b[0]);
  const open = WALL_PRIORITY.map(() => 0);
  const exposedMs = perBucket();
  let cursor = from;
  for (const [t, r, delta] of edges) {
    if (t > cursor) {
      const top = open.findIndex((n) => n > 0);
      if (top >= 0) exposedMs[WALL_PRIORITY[top]!] += t - cursor;
      cursor = t;
    }
    open[r]! += delta;
  }
  const wallMs = to - from;
  const residualMs = wallMs - WALL_PRIORITY.reduce((sum, bucket) => sum + exposedMs[bucket], 0);
  return { wallMs, exposedMs, residualMs, taskMs, evidence, untimed, fullTests };
}

/** Whole seconds past a minute, one decimal below ten seconds — never a rounded-away "0s" for a real span. */
export const formatSpan = (ms: number): string => {
  if (ms > 0 && ms < 10_000) return `${(Math.ceil(ms / 100) / 10).toString()}s`;
  const s = Math.round(ms / 1_000);
  if (s < 60) return `${s}s`;
  if (s < 3_600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3_600)}h ${Math.floor((s % 3_600) / 60)}m`;
};

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/**
 * One fact per bucket, then residual and the evidence tally — the words every surface prints. A
 * bucket whose only evidence is untimed reads `unknown`, never a zero it did not measure.
 */
export function wallBudgetFacts(b: WallBudget): Array<[label: string, fact: string]> {
  const pct = (ms: number) => b.wallMs > 0 ? ` (${Math.round((100 * ms) / b.wallMs)}%)` : "";
  const facts = WALL_PRIORITY.flatMap((bucket): Array<[string, string]> => {
    const { unknown, unmatched, interrupted } = b.untimed[bucket];
    if (OCCASIONAL.has(bucket) && !b.taskMs[bucket] && !unknown && !unmatched && !interrupted) return [];
    const notes = [
      ...(unknown ? [bucket === "worker"
        ? `${unknown} ${unknown === 1 ? "dispatch" : "dispatches"} without a launch row`
        : `${plural(unknown, "row")} without a duration`] : []),
      ...(unmatched ? [`${unmatched} unmatched`] : []),
      ...(interrupted ? [`${interrupted} cut by a restart`] : []),
    ];
    if (!b.exposedMs[bucket] && !b.taskMs[bucket] && notes.length) return [[bucket, `unknown — ${notes.join(" · ")}`]];
    const timed = `${formatSpan(b.exposedMs[bucket])}${pct(b.exposedMs[bucket])} · task-time ${formatSpan(b.taskMs[bucket])}`;
    return [[bucket, [timed, ...notes.map((note) => `${note}, untimed`)].join(" · ")]];
  });
  const { fresh, replay, reuse, unknown, noVerdict } = b.evidence;
  const { runs, final, merged } = b.fullTests;
  return [
    ...facts,
    ["residual", `${formatSpan(b.residualMs)}${pct(b.residualMs)} — unattributed, not proven idle`],
    ["gate evidence", `fresh ${fresh} · replay ${replay} · reuse ${reuse} · unknown ${unknown}${noVerdict ? ` · no verdict ${noVerdict}` : ""}`],
    ["full test runs", `${runs}${final ? ` (${final} for the final check)` : ""} for ${plural(merged, "merged task")}${merged ? ` · ${(runs / merged).toFixed(2)} per task` : ""}`],
  ];
}

export const WALL_PRIORITY_TEXT = [...WALL_PRIORITY, "residual"].join(" › ");
