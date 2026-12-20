// Checkout-local, bounded snapshots. Never open a Journal for recovery, follow a
// link, or parse a prefix as a whole engagement (the missing tail could revoke it).
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { stateDirName } from "../graph/graph.js";
import { validateGraph, type RunGraph } from "../graph/schema.js";
import { TelemetryRowSchema, type JournalEvent, type TelemetryRow } from "../run/journal.js";

const MiB = 1024 * 1024;
const cursor = "fleet-outcomes-since.json";
const resetSchema = z.strictObject({ version: z.literal(1), since: z.int().positive() });
const event = z.object({ ts: z.iso.datetime(), event: z.string().min(1), taskId: z.string().min(1).optional(), data: z.record(z.string(), z.unknown()) });
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

function directory(path: string): boolean {
  try {
    if (!lstatSync(path).isDirectory()) throw new Error("unsafe directory");
    return true;
  } catch (e) { if (missing(e)) return false; throw e; }
}

class Limit extends Error {}
function read(path: string, limit: number, budget: { bytes: number }): string {
  if (!lstatSync(path).isFile()) throw new Error("not a file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.size > limit) throw new Error("unsafe file");
    if ((budget.bytes -= before.size) < 0) throw new Limit();
    const bytes = Buffer.alloc(before.size);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error("short read");
    const after = lstatSync(path);
    if (after.ino !== before.ino || after.dev !== before.dev || after.ctimeMs !== before.ctimeMs || after.size !== before.size) throw new Error("changed");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally { closeSync(fd); }
}

function rows<T>(text: string, schema: z.ZodType<T>): T[] {
  if (!text.endsWith("\n")) throw new Error("partial log");
  const result: T[] = [];
  for (let at = 0; at < text.length;) {
    const end = text.indexOf("\n", at);
    if (result.length >= 20_000 || end - at > MiB) throw new Error("oversize log");
    result.push(schema.parse(JSON.parse(text.slice(at, end))));
    at = end + 1;
  }
  return result;
}

function readReset(dir: string): number {
  try { return resetSchema.parse(JSON.parse(read(join(dir, cursor), 256, { bytes: 256 }))).since; }
  catch (e) { if (missing(e)) return 0; throw e; }
}

export function resetOutcomes(repo: string, now: number): void {
  const dir = join(repo, stateDirName(repo));
  const data = resetSchema.parse({ version: 1, since: now });
  if (!directory(dir)) mkdirSync(dir, { mode: 0o700 });
  if (readReset(dir) > now) throw new Error("clock moved backwards");
  const tmp = join(dir, `${cursor}.${randomUUID()}`);
  writeFileSync(tmp, JSON.stringify(data) + "\n", { mode: 0o600, flag: "wx" });
  try { renameSync(tmp, join(dir, cursor)); }
  finally { rmSync(tmp, { force: true }); }
}

export interface History {
  id: string;
  graph: RunGraph;
  events: JournalEvent[];
  telemetry: TelemetryRow[];
}

export function scanOutcomes(repo: string, visit: (history: History, since: number) => void, exclude: (reason: string, n?: number) => void) {
  const dir = join(repo, stateDirName(repo)), runs = join(dir, "runs");
  const since = directory(dir) ? readReset(dir) : 0;
  if (!directory(runs)) return since;
  const handle = opendirSync(runs);
  const ids: string[] = [];
  try {
    for (let i = 0; ; i++) {
      const entry = handle.readSync();
      if (!entry) break;
      if (i >= 4096) throw new Limit();
      if (!entry.name.startsWith("run-")) continue;
      if (!entry.isDirectory() || !/^run-[a-zA-Z0-9][\w-]*$/.test(entry.name)) exclude("unsafeRun");
      else ids.push(entry.name);
    }
  } finally { handle.closeSync(); }
  const budget = { bytes: 48 * MiB };
  // Generated run ids sort by UTC, but only the journal timestamps can
  // establish recency, reset eligibility or membership of a holdout.
  if (ids.length > 100) exclude("outsideWindow", ids.length - 100);
  const window = ids.sort().slice(-100).reverse();
  for (const [index, id] of window.entries()) {
    const root = join(runs, id);
    try {
      if (!directory(root)) throw new Error("missing run");
      const events = rows(read(join(root, "journal.jsonl"), 8 * MiB, budget), event);
      const raw = JSON.parse(read(join(root, "graph.json"), 2 * MiB, budget));
      if (!Array.isArray(raw?.tasks) || raw.tasks.length > 512) throw new Error("oversize graph");
      const graph = validateGraph(raw);
      const telemetry = rows(read(join(root, "telemetry.jsonl"), MiB, budget), TelemetryRowSchema);
      visit({ id, events, graph, telemetry }, since);
    } catch (e) {
      // Keep a contiguous recent window, never a partial engagement or
      // older, smaller files cherry-picked around the byte boundary.
      if (e instanceof Limit) { exclude("outsideByteWindow", window.length - index); break; }
      exclude("unreadableOrIncompleteRun");
    }
  }
  if (readReset(dir) !== since) throw new Error("concurrent reset");
  return since;
}
