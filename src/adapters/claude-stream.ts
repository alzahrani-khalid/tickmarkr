import { usageLimitLine } from "../gates/usage-limit.js";
import type { StreamTurn } from "./types.js";

/** When a refused allowance ends; "" when the row doesn't say. */
function refusedUntil(event: Record<string, unknown>): string | undefined {
  const info = event.rate_limit_info as { status?: unknown; resetsAt?: unknown } | undefined;
  if (info?.status !== "rejected") return undefined;
  const seconds = typeof info.resetsAt === "number" && info.resetsAt > 1e9 && info.resetsAt < 1e11 ? info.resetsAt : undefined;
  return seconds === undefined ? "" : new Date(seconds * 1000).toISOString();
}

/** Claude print-mode JSONL. The final result event alone owns the answer, even if it is an error.
 * Every row before init, startup hooks included, is user-owned output and dropped; init establishes the seat boundary
 * but is not seat work; a hook row after init is a seat row, persisted and counted (D-2174).
 * Keep malformed and partial rows after that boundary as evidence, never as verdict text: one voids any earlier
 * result, and only a later complete success restores a verdict (D-2174).
 * An error result after a refused allowance gives the limit's own line as output, which is no verdict either (row 616). */
export function decodeClaudeStream(stream: string): StreamTurn {
  let started = false;
  let raw = "";
  let seatAuthoredBytes = 0;
  let output = "";
  let refused: string | undefined;
  let limited = false;
  for (const line of stream.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    let event: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) event = parsed as Record<string, unknown>;
    } catch { /* a torn or malformed row can still be seat evidence */ }
    if (!started) {
      if (event?.type !== "system" || event.subtype !== "init") continue;
      started = true;
      raw += line;
      continue;
    }
    raw += line;
    seatAuthoredBytes += Buffer.byteLength(line, "utf8");
    if (!event) [output, limited] = ["", false];
    else if (event.type === "rate_limit_event") refused = refusedUntil(event);
    else if (event.type === "result") {
      const said = typeof event.result === "string" ? event.result : "";
      limited = event.is_error === true && refused !== undefined;
      output = event.subtype === "success" && event.is_error === false ? said : limited ? usageLimitLine(said, refused || undefined) : "";
    }
  }
  return { output, raw, started, seatAuthoredBytes, ...(limited ? { limited } : {}) };
}
