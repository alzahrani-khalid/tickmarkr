import { tsEpoch, type RunSummary } from "./summarize.js";
import { isEngagementStart, type BoardEvent } from "./host.js";

type Halted = { at: number; cause: "deliberate" | "unrecorded"; signal: string | null; line: number };
export type HaltFields = { lastEventEpoch: number | null; halted?: Halted };

// R14: open-run recency comes from the current engagement. The R5 verdict is reused here.
export function haltFields(
  events: readonly BoardEvent[],
  ended: RunSummary["ended"],
  localDead: boolean,
  latest: { at: number; line: number } | undefined,
): HaltFields {
  let newest = ended === null ? latest : undefined;
  let deliberate: { signal: string | null; line: number } | undefined;
  for (const row of events) {
    const { ts, event, data, _line } = row;
    const at = tsEpoch(ts);
    if (ended !== null && (!newest || at >= newest.at)) newest = { at, line: _line };
    if (isEngagementStart(row)) {
      deliberate = undefined;
    } else if (event === "exit-cause" && data && typeof data === "object" && "cause" in data && data.cause === "deliberate") {
      const signal = "signal" in data ? data.signal : null;
      deliberate = { signal: typeof signal === "string" && signal.trim() ? signal : null, line: _line };
    }
  }
  if (!newest || ended !== null || !localDead) return { lastEventEpoch: newest?.at ?? null };
  return {
    lastEventEpoch: newest.at,
    halted: {
      at: newest.at,
      cause: deliberate ? "deliberate" : "unrecorded",
      signal: deliberate?.signal ?? null,
      line: deliberate?.line ?? newest.line,
    },
  };
}
