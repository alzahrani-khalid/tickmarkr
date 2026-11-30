import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { status } from "../../src/cli/commands/status.js";
import { StatusSnapshotSchema } from "../../src/cli/commands/status-snapshot.js";
import { graphDefinitionHash, saveGraph, stateDirName } from "../../src/graph/graph.js";
import { validateGraph, type RunGraph } from "../../src/graph/schema.js";
import type { JournalEvent } from "../../src/run/journal.js";
import { makeRepo, T } from "../helpers/tmprepo.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const ts = (second: number) => new Date(Date.UTC(2026, 10, 28, 10, 0, second)).toISOString();
const event = (name: string, second: number, taskId?: string, data: Record<string, unknown> = {}): JournalEvent =>
  ({ event: name, ts: ts(second), ...(taskId ? { taskId } : {}), data });
const graph = (ids: string[], deps: string[] = []): RunGraph => validateGraph({
  version: 1, spec: { source: "native", paths: ["spec.md"], hash: "removed-fixture" },
  tasks: ids.map(id => T(id, id === "T1" ? { deps } : {})),
});
const seat = { attempt: 0, assignment: { adapter: "codex", model: "gpt-5" } };
const end = (second: number, extra: Record<string, unknown> = {}) => event("run-end", second, undefined, {
  failed: [], human: [], blocked: [], pending: [], tipVerify: "passed", ...extra,
});
const removal = (second: number, after: RunGraph, prior = "parked") => event("task-removed", second, "T2", {
  cause: "graph-changed", prior, fingerprint: "unknown", graph: graphDefinitionHash(after),
});
const start = (before: RunGraph) => event("run-start", 0, undefined, { graphDefinitionHash: graphDefinitionHash(before), pid: 999999 });
const writeJournal = (cwd: string, rows: JournalEvent[]) => {
  const dir = join(cwd, stateDirName(cwd), "runs", "run-removed");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "journal.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
};

/** T2 parks, then a graph-changed resume removes it; T1 parks in every variant. */
const seed = (removed: boolean) => {
  const cwd = makeRepo({ "work.txt": "x\n" });
  const before = graph(["T1", "T2"]);
  const after = removed ? graph(["T1"]) : before;
  saveGraph(cwd, after);
  const rows = [
    start(before),
    event("task-dispatch", 1, "T1", seat), event("task-human", 2, "T1", { kind: "gate-fail", reason: "review red" }),
    event("task-dispatch", 3, "T2", seat), event("task-human", 4, "T2", { kind: "gate-fail", reason: "acceptance red" }),
    end(5, { human: ["T1", "T2"] }),
    ...(removed ? [
      event("run-resume", 6, undefined, { pid: 999999 }),
      removal(7, after),
      event("graph-rehash", 8, undefined, { from: graphDefinitionHash(before), to: graphDefinitionHash(after) }),
      end(9, { human: ["T1"] }),
    ] : []),
  ];
  writeJournal(cwd, rows);
  return cwd;
};
const snapshot = async (cwd: string) => StatusSnapshotSchema.parse(JSON.parse(await status(["run-removed", "--json"], cwd)));
const shippedSchema = () => JSON.parse(readFileSync(join(root, "schema/status.schema.json"), "utf8"));
const removalLine = "removed — T2 — graph-changed — prior parked";
const terminalStatus = async (cwd: string) => {
  const original = Object.getOwnPropertyDescriptors(process.stdout);
  Object.defineProperties(process.stdout, {
    isTTY: { configurable: true, value: true },
    columns: { configurable: true, value: 140 },
  });
  vi.stubEnv("NO_COLOR", undefined);
  try {
    return (await status(["run-removed"], cwd)).replace(/\x1b\[[0-9;]*m/gu, "");
  } finally {
    for (const key of ["isTTY", "columns"] as const) {
      if (original[key]) Object.defineProperty(process.stdout, key, original[key]);
      else Reflect.deleteProperty(process.stdout, key);
    }
    vi.unstubAllEnvs();
  }
};

const testCost = {
  subject: "subject", nonce: "nonce", manifestReport: "report.json",
  baseline: { commit: null, timingOrigin: null, tree: "no commit" },
  capacity: { candidate: null, baseline: null }, scale: null, scaleFiles: 0, grownRule: "unmeasured",
  sources: { candidate: "test-reporter", baseline: "none" }, source: null,
  counts: { files: 0, additions: 0, suspects: 0, unmeasured: 0 }, files: [],
};

describe("row 581: a removed task on status", () => {
  test("status counts a removed parked task in no bucket and names it removed with its cause", async () => {
    const text = await status(["run-removed"], seed(true));
    expect(text.match(/^removed — T2 — graph-changed — prior parked$/gmu), text).toHaveLength(1);
    expect(text.split("\n").filter(line => /\bT2\b/u.test(line))).toEqual(["removed — T2 — graph-changed — prior parked"]);
    expect(text).toMatch(/needs you: .* · 1 parked · 0 failed/u);
  });

  test("the status snapshot lists the removed task with its cause in no bucket and validates against the shipped schema", async () => {
    const snap = await snapshot(seed(true));
    expect(snap.removed).toEqual([{ id: "T2", cause: "graph-changed", prior: "parked" }]);
    expect(Object.values(snap.verdict.buckets).flat()).toEqual(["T1"]);
    expect(snap.tasks.map(task => task.id)).toEqual(["T1"]);
    expect(snap.parks.map(park => park.taskId)).toEqual(["T1"]);
    const shipped = shippedSchema();
    expect(shipped).toEqual({
      ...z.toJSONSchema(StatusSnapshotSchema, { io: "input", unrepresentable: "any" }),
      $comment: shipped.$comment,
    });
    const schema = z.fromJSONSchema(shipped);
    expect(schema.safeParse(snap).success).toBe(true);
    expect(schema.safeParse({ ...snap, removed: [{ id: "T2", cause: "graph-changed" }] }).success).toBe(false);
    expect(schema.safeParse({ ...snap, tasks: [{ ...snap.tasks[0], state: "removed" }] }).success).toBe(false);
  });

  test("a parked task that was not removed still reads parked on status in text and in the snapshot", async () => {
    const cwd = seed(false);
    const text = await status(["run-removed"], cwd);
    expect(text, text).not.toMatch(/removed —/u);
    expect(text).toMatch(/needs you: .* · 2 parked · 0 failed/u);
    expect(text.split("\n").some(line => /\bT2\b/u.test(line) && /parked/u.test(line))).toBe(true);
    const snap = await snapshot(cwd);
    expect("removed" in snap).toBe(false);
    expect(snap.verdict.buckets.human).toEqual(["T1", "T2"]);
    expect(snap.tasks.find(task => task.id === "T2")?.state).toBe("human");
    expect(z.fromJSONSchema(shippedSchema()).safeParse(snap).success).toBe(true);
  });

  test("review: oneline excludes and names the removed task", async () => {
    const text = await status(["run-removed", "--oneline"], seed(true));
    expect.soft(text).toContain("1 parked · 0 failed");
    expect.soft(text).toContain("removed — T2 — graph-changed");
    expect.soft(await status(["run-removed", "--oneline"], seed(false))).toContain("2 parked · 0 failed");
  });

  test("review: a later loaded graph cannot revive a removed task on status", async () => {
    const cwd = seed(true);
    saveGraph(cwd, graph(["T1", "T2"]));
    const text = await status(["run-removed"], cwd);
    expect.soft(text.split("\n").filter(line => /\bT2\b/u.test(line))).toEqual(["removed — T2 — graph-changed — prior parked"]);
    const snap = await snapshot(cwd);
    expect.soft(snap.tasks.filter(task => task.id === "T2")).toEqual([]);
    expect.soft(snap.parks.filter(park => park.taskId === "T2")).toEqual([]);
  });

  test("review: an interrupted removal clears its open snapshot approval window", async () => {
    const cwd = seed(true);
    const before = graph(["T1", "T2"]);
    const after = graph(["T1"]);
    const window = event("approval-window-start", 5, undefined, { windowMs: 60000, parked: ["T1", "T2"] });
    const rows = [
      start(before),
      event("task-dispatch", 1, "T1", seat), event("task-human", 2, "T1", { kind: "gate-fail" }),
      event("task-dispatch", 3, "T2", seat), event("task-human", 4, "T2", { kind: "gate-fail" }),
      window,
      removal(6, after),
    ];
    writeJournal(cwd, rows);
    const snap = await snapshot(cwd);
    expect(snap.removed).toEqual([{ id: "T2", cause: "graph-changed", prior: "parked" }]);
    expect(snap.approvalWindow?.parked).toEqual(["T1"]);
    writeJournal(cwd, rows.slice(0, -1));
    expect((await snapshot(cwd)).approvalWindow?.parked).toEqual(["T1", "T2"]);
  });

  test.each(["human", "failed", "blocked", "pending"] as const)("an interrupted removal clears only the removed task from the snapshot's %s bucket", async bucket => {
    const cwd = seed(false);
    const rows = [start(graph(["T1", "T2"])), end(1, { [bucket]: ["T1", "T2"] })];
    writeJournal(cwd, rows);
    expect((await snapshot(cwd)).verdict.buckets[bucket]).toEqual(["T1", "T2"]);
    writeJournal(cwd, [...rows, removal(2, graph(["T1"]), bucket === "human" ? "parked" : bucket)]);
    const snap = await snapshot(cwd);
    expect(snap.verdict.buckets[bucket]).toEqual(["T1"]);
    expect(JSON.stringify(snap.verdict)).not.toMatch(/\bT2\b/u);
  });

  test("the snapshot compares the loaded definition and counts only remaining work toward completion", async () => {
    const cwd = seed(false);
    const rows = [start(graph(["T1", "T2"])), event("merge", 1, "T1"), end(2, { human: ["T2"] })];
    writeJournal(cwd, rows);
    expect((await snapshot(cwd)).verdict.green).toBe(false);
    writeJournal(cwd, [...rows, removal(3, graph(["T1"]))]);
    const snap = await snapshot(cwd);
    expect(snap.lifecycle).toBe("COMPLETE");
    expect(snap.verdict.green).toBe(true);
  });

  test.each([{ liveDeps: [] }, { liveDeps: ["T3"] }])("a restored graph loses the removed prerequisite and keeps any live prerequisites ($liveDeps)", async ({ liveDeps }) => {
    const cwd = seed(false);
    const restored = graph(["T1", "T2", "T3"], ["T2", ...liveDeps]);
    const after = graph(["T1", "T3"], liveDeps);
    saveGraph(cwd, restored);
    const rows = [start(restored), event("task-human", 1, "T2", { kind: "gate-fail" }), end(2, { human: ["T2"], pending: ["T1", "T3"] })];
    writeJournal(cwd, rows);
    expect((await snapshot(cwd)).tasks[0]?.now.nextAction).toContain("Wait for prerequisites: T2");
    writeJournal(cwd, [...rows, removal(3, after)]);
    const plain = await status(["run-removed"], cwd);
    const oneline = await status(["run-removed", "--oneline"], cwd);
    const frame = await terminalStatus(cwd);
    expect(frame).toContain("TASKS");
    for (const rendered of [plain, oneline, frame]) {
      expect.soft(rendered, rendered).toContain(removalLine);
      expect.soft(rendered.match(/\bT2\b/gu), rendered).toHaveLength(1);
      expect.soft(rendered).not.toContain("graph not comparable");
    }
    expect.soft(plain).toMatch(/^\s+\[.\] T1 /mu);
    expect.soft(frame).toMatch(/^ {4}T1 /mu);
    expect.soft(frame).not.toContain("now: task-removed");
    const snap = await snapshot(cwd);
    expect.soft(snap.tasks.map(task => task.id)).toEqual(["T1", "T3"]);
    expect.soft(snap.parks).toEqual([]);
    expect.soft(snap.tasks[0]?.deps).toEqual(liveDeps);
    expect.soft(snap.tasks[0]?.now.nextAction).toBe(liveDeps.length ? "Wait for prerequisites: T3" : null);
    expect.soft(JSON.stringify({ ...snap, removed: undefined })).not.toMatch(/\bT2\b/u);
  });

  test("task annotations name only retained parks in plain status and oneline status", async () => {
    const cwd = seed(false);
    const rows = [start(graph(["T1", "T2"])), ...["T2", "T1"].flatMap((id, i) => [
      event("gate-result", i * 4 + 1, id, { gate: "acceptance", pass: false, judgeIndependent: false }),
      event("reroute-unavailable", i * 4 + 2, id, { pool: "implement", channel: "codex:gpt-5" }),
      event("test-cost", i * 4 + 3, id, testCost),
      event("task-human", i * 4 + 4, id, { kind: "gate-fail" }),
    ]), end(9, { human: ["T1", "T2"] })];
    writeJournal(cwd, rows);
    const before = await status(["run-removed"], cwd);
    expect(before).toContain("T2 judge not independent");
    expect(before).toContain("T2 reroute unavailable");
    expect(before).toContain("T2 subject subject nonce nonce report report.json");
    writeJournal(cwd, [...rows, removal(10, graph(["T1"]))]);
    for (const args of [[], ["--oneline"]]) {
      const rendered = await status(["run-removed", ...args], cwd);
      expect.soft(rendered).toContain(removalLine);
      expect.soft(rendered.match(/\bT2\b/gu), rendered).toHaveLength(1);
      expect.soft(rendered).toContain("T1 judge not independent");
      expect.soft(rendered).toContain("T1 reroute unavailable");
      expect.soft(rendered).toContain("journal line 7");
      if (!args.length) expect.soft(rendered).toContain("T1 subject subject nonce nonce report report.json");
    }
  });
});
