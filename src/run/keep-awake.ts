import { spawn, type ChildProcess } from "node:child_process";
import { classifyPollGap, hostClockSample, lastKernelSleep, type SleepObserver, type SleepSegment } from "./host-interruption.js";
import type { Journal, JournalEvent } from "./journal.js";

export interface KeepAwakeOptions {
  spawn?: (command: string, args: string[], options: { stdio: "ignore" }) => ChildProcess;
  platform?: NodeJS.Platform;
}
export interface SleepTotal { count: number; durationMs: number }
const POLL_MS = 60_000; // same cadence as quiet-beat; progress must not reset the sleep sample
const key = (start: number, wake: number) => `${start}:${wake}`;

/** The kernel pair, not the observer, engagement, or task, identifies a sleep. */
function records(events: readonly JournalEvent[]) {
  const seen = new Map<string, number>();
  for (const { event, data } of events) {
    if (event !== "host-slept") continue;
    const { start, wake } = data;
    if (typeof start === "number" && typeof wake === "number" && Number.isFinite(wake - start) && wake > start) {
      seen.set(key(start, wake), wake - start);
    }
  }
  return seen;
}
const total = (seen: Map<string, number>): SleepTotal | undefined => seen.size
  ? { count: seen.size, durationMs: [...seen.values()].reduce((sum, ms) => sum + ms, 0) } : undefined;
export function recordedSleep(events: readonly JournalEvent[]): SleepTotal[] {
  const value = total(records(events));
  return value ? [value] : [];
}
export const sleepText = (s: SleepTotal): string =>
  `host slept: ${s.count} time${s.count === 1 ? "" : "s"}, ${Math.round(s.durationMs)} ms total — only the last sleep of a gap is known`;

/** Passive evidence only. Never use these readings to extend a gate's deadline. */
export function startKeepAwake(journal: Pick<Journal, "read" | "append">, observer: SleepObserver, opts: KeepAwakeOptions = {}) {
  if ((opts.platform ?? process.platform) !== "darwin" || (process.env.VITEST && !opts.spawn)) return undefined;
  const append = (event: string, data: Record<string, unknown>) => {
    try { journal.append(event, undefined, data); return true; } catch { return false; }
  };
  // A failed replay prevents reliable deduplication, not the independent power assertion.
  let seen: Map<string, number> | undefined;
  try { seen = records(journal.read()); } catch { /* leave sleep totals unknown */ }
  let previous = hostClockSample();
  const began = previous.wall;
  let child: ChildProcess | undefined;
  let lostAt = Infinity;
  let finished = false;
  let closed = false;
  const observe = ({ sleep, wake }: SleepSegment) => {
    if (!seen || finished || sleep < began || seen.has(key(sleep, wake))) return;
    const durationMs = wake - sleep;
    if (append("host-slept", { start: sleep, wake, durationMs, keepAwake: child?.pid !== undefined && sleep < lostAt })) {
      seen.set(key(sleep, wake), durationMs);
    }
  };
  observer.observe = observe;
  const poll = () => {
    if (finished) return;
    const now = hostClockSample();
    const segment = lastKernelSleep();
    if (segment && previous.wall <= segment.sleep && segment.wake <= now.wall) observe(segment);
    else {
      const gap = classifyPollGap(previous, now, POLL_MS);
      if (gap) append("host-poll-overdue", { ...gap, kind: "unknown", subtractedMs: 0 });
    }
    previous = now;
  };
  const interval = setInterval(poll, POLL_MS);
  interval.unref();
  let endGrace: (() => void) | undefined;
  const ready = new Promise<void>(resolve => {
    let starting = true;
    const grace = setTimeout(() => {
      starting = false;
      if (!finished) append("keep-awake", { pid: child?.pid });
      resolve();
    }, 1_000);
    endGrace = () => { clearTimeout(grace); resolve(); };
    function failed(error: string) {
      if (finished || lostAt !== Infinity) return;
      lostAt = hostClockSample().wall;
      clearTimeout(grace);
      append("keep-awake-failed", { error });
      resolve();
    }
    try {
      // macOS honors -s on AC only. -i still prevents idle sleep on battery, -w releases both on daemon death.
      child = (opts.spawn ?? spawn)("caffeinate", ["-i", "-s", "-w", String(process.pid)], { stdio: "ignore" });
      child.on("error", error => failed(String(error)));
      child.once("exit", (code, signal) => failed(`caffeinate exited${starting ? " within one second" : ""} (code ${code}, signal ${signal})`));
    } catch (error) { failed(String(error)); }
  });
  // No observations after a terminal journal row. Keep the child alive through the close itself.
  const finish = () => {
    if (!finished) {
      clearInterval(interval);
      endGrace?.();
      poll();
      finished = true;
      delete observer.observe;
    }
    return seen && total(seen);
  };
  return { ready, finish, close() {
    finish();
    if (closed) return;
    closed = true;
    try { child?.kill(); } catch { /* best effort */ }
  } };
}
