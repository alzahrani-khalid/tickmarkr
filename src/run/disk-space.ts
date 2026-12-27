import { AsyncLocalStorage } from "node:async_hooks";
import { statfsSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const DISK_PAUSE = "disk-space-pause";
export const MIN_FREE_MIB = 512;
const MIB = 1024n * 1024n;
export type DiskUse = "start" | "task" | "baseline" | "verify" | "focused" | "detached";

export class DiskSpacePause extends Error {
  constructor(readonly path: string, readonly use: DiskUse, readonly freeMiB: number,
    readonly requiredMiB: number, readonly runId?: string) {
    const retry = runId ? `tickmarkr resume ${runId}` : "retry the original command";
    super(`disk space check paused ${use} at ${path} (${freeMiB} MiB free, ${requiredMiB} MiB required). `
      + `Inspect tickmarkr clean, free space on this volume and ${retry}.`);
    this.name = "DiskSpacePause";
  }
}

export function diskReserveMiB(): number {
  const raw = process.env.TICKMARKR_MIN_FREE_MIB;
  if (raw === undefined) return MIN_FREE_MIB;
  const minimum = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(minimum)) {
    throw new Error("TICKMARKR_MIN_FREE_MIB must be a positive whole number of MiB");
  }
  return minimum;
}

/** Query the new checkout's volume, including a separate temp volume for verify. */
export function availableMiB(path: string): number {
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    try {
      const { bavail, bsize, blocks } = statfsSync(dir, { bigint: true });
      // ramfs, an unlimited tmpfs and some FUSE mounts report no size at all. That is not an empty volume.
      if (bsize <= 0n || blocks <= 0n) throw new Error("the volume does not report its size");
      return Math.max(0, Number(bavail * bsize / MIB));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dir === dirname(dir)) throw error;
    }
  }
}

interface Monitor { runId: string; pause: (error: DiskSpacePause) => void }
const monitor = new AsyncLocalStorage<{ active?: Monitor }>();

/** A focused check, baseline or tip checkout runs under the same daemon even
 * when a caller converts checkout exceptions to ordinary verification results. */
export function withDiskMonitor<T>(work: () => T): T {
  return monitor.run({}, work);
}

export function onDiskPause(runId: string, pause: Monitor["pause"]): void {
  const store = monitor.getStore();
  if (store) store.active = { runId, pause };
}

/** Free space when it is measurably below the reserve. A volume that cannot be measured never blocks work:
 * freeing space could not satisfy the check. */
function shortfall(path: string, required: number): number | undefined {
  let free: number;
  try { free = availableMiB(path); } catch { return undefined; }
  return free < required ? free : undefined;
}

/** For a caller that can wait or skip instead of pausing the run. */
export function diskSpaceLow(path: string): boolean {
  return shortfall(path, diskReserveMiB()) !== undefined;
}

export function requireDiskSpace(path: string, use: DiskUse, resume?: string): void {
  const required = diskReserveMiB();
  const free = shortfall(path, required);
  if (free === undefined) return;
  const active = monitor.getStore()?.active;
  const error = new DiskSpacePause(path, use, free, required, active?.runId ?? resume);
  active?.pause(error);
  throw error;
}
