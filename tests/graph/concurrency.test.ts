import { expect, test } from "vitest";
import { concurrencyProfile } from "../../src/graph/concurrency.js";
import { dispatchWaves } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { T } from "../helpers/tmprepo.js";

const graphOf = (tasks: unknown[]) => validateGraph({ version: 1, spec: { source: "native", paths: ["s.md"], hash: "h" }, tasks });
const chain = (length: number, first: string[] = []) =>
  Array.from({ length }, (_, i) => T(`C${i + 1}`, i === 0 ? { deps: first } : { deps: [`C${i}`] }));
/** Seventeen tasks: eight that need nothing, one behind a chain of eight. */
const wide = () => [...Array.from({ length: 8 }, (_, i) => T(`R${i + 1}`)), ...chain(9)];

test("a strict chain is as wide as one task", () => {
  expect(concurrencyProfile(graphOf(chain(5)))).toMatchObject({ pending: 5, floorWaves: 5, peakReady: 1, slotsForFloor: 1, unreachable: [] });
});

test("a wide graph names the fewest slots that reach its critical path, found by trying each count and not from its peak", () => {
  const profile = concurrencyProfile(graphOf(wide()));
  expect(profile).toMatchObject({ pending: 17, floorWaves: 9, peakReady: 9, slotsForFloor: 2 });
  expect([1, 2, 3, 9].map(profile.wavesAt)).toEqual([17, 9, 9, 9]);
});

test("its waves are the waves the daemon's own order gives, also for prioritized work", () => {
  const graph = graphOf([...wide(), T("L")]);
  const first = new Set(["L"]);
  for (const slots of [1, 2, 3]) {
    expect(concurrencyProfile(graph, first).wavesAt(slots)).toBe(Math.max(...dispatchWaves(graph, slots, first).values()));
  }
});

test("only what is left counts: merged tasks are out, and work under way is still to be done", () => {
  const done = graphOf(wide().map((task) => (task.id.startsWith("R") ? { ...task, status: "done" } : task)));
  expect(concurrencyProfile(done)).toMatchObject({ pending: 9, peakReady: 1, slotsForFloor: 1 });
  const under = graphOf(wide().map((task) => (task.id === "R1" ? { ...task, status: "running" } : task.id === "R2" ? { ...task, status: "gated" } : task)));
  expect(concurrencyProfile(under)).toMatchObject({ pending: 17, peakReady: 9 });
});

test("a task behind a failed one is named and is in no wave", () => {
  const graph = graphOf([T("P", { status: "failed" }), T("B", { deps: ["P"] }), T("F")]);
  expect(concurrencyProfile(graph)).toMatchObject({ pending: 1, unreachable: ["B"], floorWaves: 1 });
});

test("a task that waits for an approval counts the same before and after it parks", () => {
  const behind = ["C", "D", "E", "F"].map((id) => T(id, { deps: ["B"] }));
  const at = (status: string) => { const { wavesAt: _waves, ...rest } = concurrencyProfile(graphOf([T("A", { status: "running" }), T("B", { humanGate: true, status }), ...behind])); return rest; };
  expect(at("human")).toEqual(at("pending"));
  expect(at("human")).toMatchObject({ pending: 6, slotsForFloor: 4 });
});

test("nothing left is no wave and one slot", () => {
  const graph = graphOf(chain(2).map((task) => ({ ...task, status: "done" })));
  const profile = concurrencyProfile(graph);
  expect(profile).toMatchObject({ pending: 0, unreachable: [], floorWaves: 0, peakReady: 0, slotsForFloor: 1 });
  expect(profile.wavesAt(3)).toBe(0);
});

test("the graph it reads is left as it was", () => {
  const graph = graphOf([T("A", { status: "running" }), T("B")]);
  const before = structuredClone(graph);
  concurrencyProfile(graph);
  expect(graph).toEqual(before);
});
