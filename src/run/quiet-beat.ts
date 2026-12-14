import type { Journal } from "./journal.js";

const QUIET_MS = 60_000;

export interface QuietBeatClock {
  now(): number;
  schedule(delayMs: number, wake: () => void): () => void;
}

const clock: QuietBeatClock = {
  now: () => performance.now(),
  schedule(delayMs, wake) {
    const timer = setTimeout(wake, delayMs);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

export function startQuietBeat(journal: Journal, engagementId: string, time = clock): () => void {
  let sample = journal.progressSample();
  let since = time.now();
  let stopped = false;
  let cancel = time.schedule(QUIET_MS, wake);

  function wake(): void {
    if (stopped) return;
    const observed = journal.progressSample();
    const remaining = QUIET_MS - (time.now() - since);
    if (observed !== undefined && observed === sample) {
      if (remaining > 0) {
        cancel = time.schedule(remaining, wake);
        return;
      }
      const beforeAdmission = journal.progressSample();
      if (beforeAdmission === observed) {
        try { journal.tryDaemonBeat(engagementId, beforeAdmission); }
        catch { /* An uncertain write leaves normal journal recovery in charge. */ }
      }
    }
    if (stopped) return;
    sample = journal.progressSample();
    since = time.now();
    cancel = time.schedule(QUIET_MS, wake);
  }

  return () => {
    if (stopped) return;
    stopped = true;
    cancel();
  };
}
