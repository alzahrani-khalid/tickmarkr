import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { MODEL_ID_RE } from "../adapters/types.js";

// A dispatch is an intention. Only a matching launch proves worker use. Never
// infer absence from a partial journal or join attempts across a resume.
const row = z.object({
  event: z.string().min(1), ts: z.iso.datetime({ offset: true }), taskId: z.string().optional(),
  data: z.record(z.string(), z.unknown()).default({}),
});
const seat = z.object({ adapter: z.string().regex(/^[a-z0-9-]+$/), model: z.string().regex(MODEL_ID_RE) });
const ordinal = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const WINDOW = 30 * 86_400_000;

function launches(rows: z.infer<typeof row>[], run: string, now: number): string[] | undefined {
  const pending = new Map<string, { key: string; attempt: unknown }>();
  const dispatched = new Set<string>(), keys = new Set<string>();
  let ended = false, last = 0;
  for (const { event, data, taskId, ts } of rows) {
    const at = Date.parse(ts);
    if (at < last || at > now) return;
    last = at;
    if (event === "run-end") {
      if (ended || data.fatal === true || (data.runId !== undefined && data.runId !== run)) return;
      ended = true;
      continue;
    }
    // Worktree removal, reconciliation, and supersession can follow run-end.
    if (event !== "task-dispatch" && event !== "worker-launch") continue;
    if (ended || !taskId?.trim() || !ordinal(data.workerDispatchOrdinal)) return;
    if (data.attempt !== undefined && !ordinal(data.attempt)) return;
    const ref = `${taskId}:${data.workerDispatchOrdinal}`;
    if (event === "task-dispatch") {
      const a = seat.safeParse(data.assignment);
      if (!a.success || dispatched.has(ref)) return;
      dispatched.add(ref);
      pending.set(ref, { key: `${a.data.adapter}:${a.data.model}`, attempt: data.attempt });
    } else {
      const dispatch = pending.get(ref);
      if (!dispatch || (dispatch.attempt !== undefined && data.attempt !== undefined && data.attempt !== dispatch.attempt)) return;
      // Production launches carry the ordinal, not a second assignment. If a
      // writer supplies both, disagreeing identities make the join ambiguous.
      if (data.assignment !== undefined || data.adapter !== undefined || data.model !== undefined) {
        const a = seat.safeParse(data.assignment ?? data);
        if (!a.success || `${a.data.adapter}:${a.data.model}` !== dispatch.key) return;
      }
      pending.delete(ref);
      keys.add(dispatch.key);
    }
  }
  if (ended && !pending.size && keys.size) return [...keys];
}

export function latestWorkerUsage(runs: string, now: number): { run: string; keys: string[] } | undefined {
  let newest = -Infinity, workers: { run: string; keys: string[] } | undefined;
  try {
    for (const dir of readdirSync(runs, { withFileTypes: true })) {
      const run = dir.name;
      if (!dir.isDirectory() || !/^run-[\w-]+$/.test(run)) continue;
      let text: string;
      try { text = readFileSync(join(runs, run, "journal.jsonl"), "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      const events: z.infer<typeof row>[] = [];
      let malformed = false;
      for (const line of text.trimEnd().split("\n")) {
        try { events.push(row.parse(JSON.parse(line))); }
        catch { malformed = true; /* retain the lifecycle timestamp, not a partial usage answer */ }
      }
      // Physical first/last lines are not lifecycle boundaries. A later pending
      // resume or a tie must not fall back to an older negative observation.
      const start = events.findIndex(e => e.event === "run-start");
      const resume = events.map(e => e.event).lastIndexOf("run-resume");
      const index = Math.max(start, resume);
      if (index < 0) continue;
      const at = Date.parse(events[index].ts);
      if (at < newest || now - at > WINDOW) continue;
      const ambiguous = malformed || at === newest || start < 0 || (resume >= 0 && resume < start)
        || events.some((e, i) => (i !== start && e.event === "run-start")
          || (i < start && ["task-dispatch", "worker-launch", "run-end"].includes(e.event)));
      newest = at;
      const keys = ambiguous ? undefined : launches(events.slice(index), run, now);
      workers = keys && { run, keys };
    }
  } catch { return undefined; /* unreadable or torn evidence is never proof of non-use */ }
  return workers;
}
