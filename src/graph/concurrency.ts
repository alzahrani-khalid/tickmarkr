import { dispatchWaves, setStatus } from "./graph.js";
import type { RunGraph } from "./schema.js";

/** How wide a graph can run, in dispatch waves of its pending tasks. Computed from `dispatchWaves` alone, so plan and daemon cannot disagree. */
export interface ConcurrencyProfile {
  /** Tasks left to do that some wave reaches. */
  readonly pending: number;
  /** Tasks left to do that no wave reaches: they stand behind a task that failed. */
  readonly unreachable: readonly string[];
  /** Waves with a slot for every ready task: the critical path of what is pending. */
  readonly floorWaves: number;
  /** The widest of those waves. */
  readonly peakReady: number;
  /** The fewest slots that need no more waves than `floorWaves`; 1 when nothing is pending. */
  readonly slotsForFloor: number;
  /** Waves at `slots` slots. */
  readonly wavesAt: (slots: number) => number;
}

const EMPTY: ReadonlySet<string> = new Set();

/**
 * The profile of `graph` by the statuses it carries. Work already under way ("running", "gated") counts as left to do: on a resume
 * it is dispatched again, and in a live run it still holds what stands behind it. So does a task that waits for a person ("human"),
 * before and after it parks: the answer usually comes while the run is on, and a count without it would leave the run narrow then.
 */
export function concurrencyProfile(graph: RunGraph, prioritized: ReadonlySet<string> = EMPTY): ConcurrencyProfile {
  const ready = graph.tasks.filter((task) => task.status === "running" || task.status === "gated" || task.status === "human")
    .reduce((g, task) => setStatus(g, task.id, "pending"), graph);
  const count = (slots: number) => Math.max(0, ...dispatchWaves(ready, slots, prioritized).values());
  const widest = dispatchWaves(ready, Math.max(1, ready.tasks.length), prioritized);
  const floorWaves = Math.max(0, ...widest.values());
  const width = new Map<number, number>();
  for (const wave of widest.values()) width.set(wave, (width.get(wave) ?? 0) + 1);
  const peakReady = Math.max(0, ...width.values());
  // Every count is tried in turn: a list schedule can need more waves with more slots, so no search may skip one.
  let slotsForFloor = 1;
  while (slotsForFloor < peakReady && count(slotsForFloor) > floorWaves) slotsForFloor++;
  return {
    pending: widest.size,
    unreachable: ready.tasks.filter((task) => task.status === "pending" && !widest.has(task.id)).map((task) => task.id),
    floorWaves, peakReady, slotsForFloor, wavesAt: count,
  };
}
