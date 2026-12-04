import { tsEpoch, type RunSummary } from "./summarize.js";

type BoardEvent = { ts?: unknown; event?: unknown; data?: unknown; _line: number };
type Halted = { at: number; cause: "deliberate" | "unrecorded"; signal: string | null; line: number };
export type HaltFields = { lastEventEpoch: number | null; halted?: Halted };

// R239, PORT-RULES R14: the run's newest journal timestamp is the last evidence, never a file mtime.
// The closed halt table uses the existing R5 verdict without another probe. Only a deliberate exit
// in the current leg supplies a cause; an unclean exit row describes an earlier leg.
export function haltFields(events: readonly BoardEvent[], { ended, alive }: Pick<RunSummary, "ended" | "alive">): HaltFields {
  let newest: { at: number; line: number } | undefined;
  let deliberate: { signal: string | null; line: number } | undefined;
  for (const { ts, event, data, _line } of events) {
    const at = tsEpoch(ts);
    if (!newest || at >= newest.at) newest = { at, line: _line };
    if (event === "run-start" || event === "run-resume") {
      deliberate = undefined;
    } else if (event === "exit-cause" && data && typeof data === "object" && "cause" in data && data.cause === "deliberate") {
      const signal = "signal" in data ? data.signal : null;
      deliberate = { signal: typeof signal === "string" && signal.trim() ? signal : null, line: _line };
    }
  }
  if (!newest || ended !== null || alive === true) return { lastEventEpoch: newest?.at ?? null };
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
