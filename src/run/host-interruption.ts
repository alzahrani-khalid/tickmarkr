import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import type { Journal } from "./journal.js";

/**
 * OBS-953 (+add): a budget counted in raw wall time charged a lid-close to the operation that
 * was running. Each poll compares how far the wall clock and the monotonic clock advanced since the
 * last one. Wall advancing more than monotonic by over CLOCK_JUMP_SLACK_MS is a DETECTED discontinuity
 * (`host-suspend`): its offset is subtracted from the active elapsed time of an operation started before
 * it ended. A poll that arrives overdue while both clocks advanced together is recorded as `unknown`
 * unless a kernel sleep record explains it — an ambiguous gap never excuses an active hang. Whether the host really slept
 * is not provable from these clocks (a manually set clock jumps the same way); only the offset is.
 */
export const CLOCK_JUMP_SLACK_MS = 1_000;
export interface HostInterruption {
  kind: "host-suspend" | "unknown";
  /** Wall time of the previous poll and of the poll that observed the gap. */
  from: number;
  to: number;
  wallMs: number;
  monoMs: number;
  /** The larger of the observed clock offset and the kernel sleep overlap. */
  subtractedMs: number;
}
export interface HangClocks { wall: () => number; mono: () => number }
const systemClocks: HangClocks = { wall: () => Date.now(), mono: () => performance.now() };
let hangClocks = systemClocks;
export const setHangClocksForTests = (clocks: HangClocks): void => { hangClocks = clocks; };
export const resetHangClocksForTests = (): void => { hangClocks = systemClocks; };

/** A poll gap worth recording, or undefined for an on-time poll. */
export function classifyPollGap(prev: { wall: number; mono: number }, now: { wall: number; mono: number }, pollMs: number): HostInterruption | undefined {
  const wallMs = now.wall - prev.wall;
  const monoMs = now.mono - prev.mono;
  const gap = { from: prev.wall, to: now.wall, wallMs, monoMs };
  if (wallMs > 0 && monoMs >= 0 && wallMs - monoMs > CLOCK_JUMP_SLACK_MS) {
    return { kind: "host-suspend", ...gap, subtractedMs: wallMs - monoMs };
  }
  if (Math.max(wallMs, monoMs) > pollMs + CLOCK_JUMP_SLACK_MS) {
    return { kind: "unknown", ...gap, subtractedMs: 0 };
  }
  return undefined;
}
/**
 * v2.6.8 P4: an overdue poll on Darwin asks the kernel when it last slept and woke (`sysctl -n kern.sleeptime
 * kern.waketime`), synchronously and bounded, before that poll's hang decision; the segment's overlap with the gap is
 * credited as `host-suspend`. Unreadable evidence is unknown and credits 0. NAMED RESIDUAL: the kernel keeps only the
 * MOST RECENT segment, so a gap holding several sleeps or maintenance DarkWakes credits only the last one — that
 * under-credit fails closed: the file can still be killed as a hang, as on 2.6.7.
 */
export interface SleepSegment { sleep: number; wake: number }
export interface SleepEvidence {
  platform: () => NodeJS.Platform;
  /** The synchronous OS-command boundary (spawnSync's shape). */
  command: (file: string, args: string[], opts: { encoding: "utf8"; timeout: number; maxBuffer: number; killSignal: "SIGKILL" }) =>
    { status: number | null; signal: NodeJS.Signals | null; stdout?: string; stderr?: string; error?: Error };
  /** Replaces the default sysctl reader; production supplies none. */
  reader?: () => SleepSegment | undefined;
}
const systemSleepEvidence: SleepEvidence = { platform: () => process.platform, command: (file, args, opts) => spawnSync(file, args, opts) };
let sleepEvidence = systemSleepEvidence;
export const setSleepEvidenceForTests = (evidence: Partial<SleepEvidence>): void => { sleepEvidence = { ...systemSleepEvidence, ...evidence }; };
export const resetSleepEvidenceForTests = (): void => { sleepEvidence = systemSleepEvidence; };
const SYSCTL_TIMEOUT_MS = 1_000, SYSCTL_MAX_BYTES = 4_096;
const SYSCTL_STAMP = /^\{ sec = (\d{1,15}), usec = (\d{1,6}) \} [A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/;
/** Lazy: runs only from an overdue poll, never at import. A timeout or overrun of 1000 ms, a signal, nonzero exit, more
 * than 4096 combined output bytes, or a truncated, unparseable or reversed pair is unknown. spawnSync SIGKILLs the child
 * at either bound and joins it: a child ignoring SIGTERM cannot hold the poll, so hang enforcement still runs. */
function readDarwinSleepSegment(): SleepSegment | undefined {
  const startedMs = hangClocks.mono();
  const r = sleepEvidence.command("sysctl", ["-n", "kern.sleeptime", "kern.waketime"], { encoding: "utf8", timeout: SYSCTL_TIMEOUT_MS, maxBuffer: SYSCTL_MAX_BYTES, killSignal: "SIGKILL" });
  const out = r.stdout ?? "", err = r.stderr ?? "";
  if (hangClocks.mono() - startedMs >= SYSCTL_TIMEOUT_MS || r.error || r.signal || r.status !== 0
    || Buffer.byteLength(out) + Buffer.byteLength(err) > SYSCTL_MAX_BYTES) return undefined;
  const [sleep, wake, ...rest] = out.replace(/\n$/, "").split("\n").map((line) => SYSCTL_STAMP.exec(line))
    .map((m) => m ? Number(m[1]) * 1000 + Number(m[2]) / 1000 : NaN);
  return !rest.length && sleep! < wake! ? { sleep: sleep!, wake: wake! } : undefined;
}
/** Read once per sample. Verification clocks retain their own overlap/credit rules. */
export function lastKernelSleep(): SleepSegment | undefined {
  if (sleepEvidence.platform() !== "darwin" || (process.env.VITEST && sleepEvidence === systemSleepEvidence)) return undefined;
  try {
    const segment = (sleepEvidence.reader ?? readDarwinSleepSegment)();
    return segment && Number.isFinite(segment.sleep) && Number.isFinite(segment.wake) && segment.sleep < segment.wake
      ? segment : undefined;
  } catch { return undefined; }
}

// Separate from the budget sink: seat clocks without a gate journal still see kernel evidence.
export interface SleepObserver { observe?: (segment: SleepSegment) => void }
const sleepObserver = new AsyncLocalStorage<SleepObserver>();
export const withSleepObserver = <T>(observer: SleepObserver, run: () => T): T => sleepObserver.run(observer, run);

/** One overdue gap's evidence: its wall-over-monotonic offset and its overlap [sleep, wake] with the kernel segment. */
interface SuspendCredit { from: number; to: number; offsetMs: number; segment?: SleepSegment }
/** Per gap, a file started at `startedAt` is credited the larger of the offset it sat through and its own overlap with
 * the kernel segment: the same suspend is never counted twice, and nothing before the file started is credited. */
const suspendedSince = (credits: readonly SuspendCredit[], startedAt: number): number =>
  credits.reduce((sum, c) => sum + Math.max(Math.min(c.offsetMs, Math.max(0, c.to - Math.max(c.from, startedAt))),
    c.segment ? Math.max(0, c.segment.wake - Math.max(c.segment.sleep, startedAt)) : 0), 0);

// The daemon journals each interruption where it ran (task gate, tip verify); no sink, no journal row.
const interruptionSink = new AsyncLocalStorage<(interruption: HostInterruption) => void>();
export const runWithInterruptionSink = <T>(sink: (interruption: HostInterruption) => void, run: () => Promise<T>): Promise<T> =>
  interruptionSink.run(sink, run);

/** Journal the observation on the invocation's task, or at run level for baseline and tip commands. */
export const journalInterruption = (journal: Pick<Journal, "append">, taskId: string | undefined) => (gap: HostInterruption): void => {
  journal.append(gap.kind === "host-suspend" ? "host-suspend" : "host-poll-overdue", taskId, { ...gap });
};

export const HOST_DEADLINE_CHECK_MS = 1_000;

export interface TimeoutObservation {
  limitMs: number;
  activeMs: number;
  wallMs: number;
  latenessMs: number;
  gap?: HostInterruption;
  cause?: "suspended" | "unknown";
}

export function describeTimeout({ limitMs, activeMs, wallMs, latenessMs, gap, cause }: TimeoutObservation): string {
  return `${limitMs} ms limit, ${Math.round(activeMs)} ms active of ${Math.round(wallMs)} ms wall, ${Math.round(latenessMs)} ms late`
    + (gap ? `, ${Math.round(gap.wallMs)} ms gap (${cause})` : "");
}

export const hostClockSample = () => ({ wall: hangClocks.wall(), mono: hangClocks.mono() });

/** One invocation's samples and credits. File budgets can look up only the part they lived through. */
export class HostClock {
  private readonly start = hostClockSample();
  private last = this.start;
  private current = this.start;
  private priorActiveMs = 0;
  private readonly credits: SuspendCredit[] = [];
  private creditedUntil = -Infinity;
  private creditedMs = 0;
  private scheduledMs = 0;
  private gap?: HostInterruption;
  private readonly sink = interruptionSink.getStore();
  private readonly sleep = sleepObserver.getStore();

  constructor(private readonly onGap?: (gap: HostInterruption) => void, private readonly journal = true) {}

  get wallNow(): number { return this.current.wall; }
  get wallMs(): number { return Math.max(0, this.current.wall - this.start.wall); }
  get suspendedMs(): number { return this.creditedMs; }
  get activeMs(): number {
    const elapsedMs = Math.max(this.wallMs, this.current.mono - this.start.mono, this.scheduledMs);
    return Math.max(this.priorActiveMs, elapsedMs - this.creditedMs);
  }

  suspendedSince(startedAt: number): number {
    return suspendedSince(this.credits, startedAt);
  }

  check(expectedMs: number, options?: { scheduledMs?: number; completedWait?: boolean }): HostInterruption | undefined {
    const previous = this.last;
    this.priorActiveMs = this.activeMs;
    this.scheduledMs = options?.scheduledMs ?? this.scheduledMs;
    this.current = this.last = hostClockSample();
    let gap = classifyPollGap(previous, this.current, expectedMs);
    if (!gap) return undefined;
    // A driver wait that returned within its requested wall interval has no overdue time.
    if (options?.completedWait && gap.wallMs >= 0 && gap.wallMs <= expectedMs && gap.monoMs <= expectedMs) return undefined;

    if (gap.wallMs > 0 && gap.monoMs >= 0) {
      let os: SleepSegment | undefined;
      if (sleepEvidence.platform() === "darwin") {
        os = lastKernelSleep();
        // Keep the bounded read's service time out of the next gap.
        this.last = hostClockSample();
      }
      if (os && os.sleep >= gap.from && os.wake <= gap.to) this.sleep?.observe?.(os);
      const from = Math.min(gap.to, Math.max(gap.from, this.creditedUntil));
      const offsetMs = Math.min(gap.subtractedMs, gap.to - from);
      const sleep = Math.max(os?.sleep ?? Infinity, from);
      const wake = Math.min(os?.wake ?? -Infinity, gap.to);
      const osMs = wake > sleep ? wake - sleep : 0;
      if (offsetMs || osMs) {
        this.credits.push({ from, to: gap.to, offsetMs, ...(osMs ? { segment: { sleep, wake } } : {}) });
        // Model the offset at the end of the gap, as suspendedSince does for a later file start.
        this.creditedUntil = offsetMs ? gap.to : wake;
      }
      const subtractedMs = Math.max(offsetMs, osMs);
      this.creditedMs += subtractedMs;
      gap = { ...gap, subtractedMs, kind: subtractedMs ? "host-suspend" : "unknown" };
    }
    this.gap = gap;
    this.onGap?.(gap);
    if (this.journal) this.sink?.(gap);
    return gap;
  }

  timeout(limitMs: number, deadlineMs = limitMs, startedAt?: number): TimeoutObservation {
    const wallMs = startedAt === undefined ? this.wallMs : Math.max(0, this.wallNow - startedAt);
    const activeMs = startedAt === undefined ? this.activeMs : Math.max(0, wallMs - this.suspendedSince(startedAt));
    const gap = this.gap && (startedAt === undefined || this.gap.to > startedAt) ? this.gap : undefined;
    return {
      limitMs, activeMs, wallMs, latenessMs: Math.max(0, activeMs - deadlineMs),
      ...(gap ? { gap, cause: gap.kind === "host-suspend" ? "suspended" : "unknown" } : {}),
    };
  }
}

/** Check at the remaining deadline or the sampling interval, whichever comes first. After a gap,
 * let pending child exit and pipe events run before deciding whether to send a timeout signal. */
export function pollHostDeadline(clock: HostClock, initialMs: number, check: (gap?: HostInterruption) => number | undefined) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: ReturnType<typeof setImmediate> | undefined;
  let stopped = false;
  let expectedMs = initialMs;
  let scheduledMs = 0;
  const arm = (ms: number) => {
    expectedMs = Math.max(1, Math.ceil(ms));
    timer = setTimeout(() => {
      // Timer delivery independently witnesses the elapsed scheduled waits.
      scheduledMs += expectedMs;
      const gap = clock.check(expectedMs, { scheduledMs });
      if (stopped) return;
      const decide = () => {
        if (stopped) return;
        const observed = gap ? clock.check(0) ?? gap : undefined;
        if (stopped) return;
        const next = check(observed);
        if (!stopped && next !== undefined) arm(next);
      };
      if (gap) pending = setImmediate(decide);
      else decide();
    }, expectedMs);
  };
  arm(initialMs);
  return {
    sample: () => { if (!stopped) clock.check(expectedMs); },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      clearImmediate(pending);
    },
  };
}
