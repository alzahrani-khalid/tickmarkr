import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { report } from "../../src/cli/commands/report.js";
import { status } from "../../src/cli/commands/status.js";
import { graphDefinitionHash, saveGraph, tickmarkrDir } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { cellWidth } from "../../src/tui/cockpit/width.js";
import { recordFatalRunEnd } from "../../src/run/daemon.js";
import { Journal, type JournalEvent } from "../../src/run/journal.js";
import { wallBudget, wallBudgetFacts, WALL_PRIORITY, type WallBucket } from "../../src/run/wall-budget.js";
import { makeRepo } from "../helpers/tmprepo.js";

// v1.53 T5: supersession renders in the report header on BOTH runs — `superseded by` from the prior
// run's appended superseded event, `supersedes` from the superseding run's own run-start stamp.
describe("v1.53 supersession in the report header", () => {
  test("the report header of a superseded run names the superseding run", async () => {
    const repo = makeRepo({ "keep.txt": "x\n" });
    const j = Journal.create(repo, "run-old");
    j.append("run-start", undefined, { baseRef: "x" });
    j.append("superseded", undefined, { by: "run-new" });
    const out = await report(["run-old"], repo);
    expect(out.split("\n\n")[0]).toContain("superseded by run-new"); // header block, before any section
    const md = await report(["run-old", "--md"], repo);
    expect(md).toContain("**superseded by:** run-new");
  });

  test("the report header of the superseding run names the run it supersedes", async () => {
    const repo = makeRepo({ "keep.txt": "x\n" });
    const j = Journal.create(repo, "run-new");
    j.append("run-start", undefined, { baseRef: "x", supersedes: "run-old" });
    const out = await report(["run-new"], repo);
    expect(out.split("\n\n")[0]).toContain("supersedes run-old");
    const md = await report(["run-new", "--md"], repo);
    expect(md).toContain("**supersedes:** run-old");
  });
});

describe("tickmarkr report --md usage and efficiency", () => {
  test("renders measured and unmetered channels, deterministic efficiency, and routing evidence", async () => {
    const repo = makeRepo({ "keep.txt": "x\n" });
    const j = Journal.create(repo, "run-record");
    writeFileSync(join(j.dir, "journal.jsonl"), [
      { ts: "2026-07-13T10:00:00.000Z", event: "run-start", data: {} },
      { ts: "2026-07-13T10:00:01.000Z", event: "task-dispatch", taskId: "T1", data: { provenance: "floor cheap (config floors), marginal-cost auto (via learned score 0.750 (n=6) over api:static 0.100)" } },
      { ts: "2026-07-13T10:00:02.000Z", event: "route-deviation", taskId: "T1", data: { static: "api:static", chosen: "api:metered", score: 0.75, staticScore: 0.1, n: 6 } },
      { ts: "2026-07-13T10:00:03.000Z", event: "gate-result", taskId: "T1", data: { gate: "build", pass: false } },
      { ts: "2026-07-13T10:00:04.000Z", event: "gate-result", taskId: "T1", data: { gate: "build", pass: false } },
      { ts: "2026-07-13T10:00:05.000Z", event: "consult-verdict", taskId: "T1", data: { action: "retry" } },
      { ts: "2026-07-13T10:00:06.000Z", event: "escalation", taskId: "T1", data: { step: "escalate" } },
      { ts: "2026-07-13T10:01:30.000Z", event: "run-end", data: {} },
    ].map(JSON.stringify).join("\n") + "\n");
    j.telemetry({ taskId: "T1", shape: "implement", adapter: "api", model: "metered", channel: "api", attempts: 1, outcome: "done", durationMs: 1, firstAttemptOk: true, tokens: { input: 1_000_000, output: 1_000_000 }, meteredAttempts: 1 });
    j.telemetry({ taskId: "T2", shape: "implement", adapter: "claude-code", model: "sub", channel: "sub", attempts: 2, outcome: "done", durationMs: 1, firstAttemptOk: false, tokens: { input: 1_000_000, output: 0 }, meteredAttempts: 2 });
    j.telemetry({ taskId: "T3", shape: "implement", adapter: "legacy", model: "unmetered", channel: "sub", attempts: 4, outcome: "done", durationMs: 1 });
    writeFileSync(join(tickmarkrDir(repo), "config.yaml"), `cost:
  models:
    metered: { inPerMtok: 5, outPerMtok: 25, rateDate: 2026-07-13 }
    sub: { inPerMtok: 3, outPerMtok: 15, rateDate: 2026-07-13 }
  subs:
    claude-code: { planMonthly: 200, windowsPerMonthLow: 400, windowsPerMonthHigh: 1200 }
`);

    const journalBefore = readFileSync(join(j.dir, "journal.jsonl"));
    const telemetryBefore = readFileSync(join(j.dir, "telemetry.jsonl"));
    const out = await report(["run-record", "--md"], repo);

    expect(readFileSync(join(j.dir, "journal.jsonl"))).toEqual(journalBefore);
    expect(readFileSync(join(j.dir, "telemetry.jsonl"))).toEqual(telemetryBefore);
    expect(out).toContain("## Usage & efficiency");
    expect(out).toMatch(/api:metered[^\n]*tokens: in 1,000,000[^\n]*\$30[^\n]*basis:[^\n]*2026-07-13/);
    expect(out).toMatch(/claude-code:sub[^\n]*windows: 2[^\n]*\$0\.333333–\$1[^\n]*basis:/);
    expect(out).toMatch(/legacy:unmetered[^\n]*attempts\/windows: 4[^\n]*not measurable/);
    expect(out).toContain("**first-attempt rate (engagement-local telemetry):** 1/2 (50%)");
    expect(out).toContain("**gate failures:** build: 2");
    expect(out).toContain("**consults:** 1");
    expect(out).toContain("**escalations:** 1");
    expect(out).toContain("**wall-clock:** 1m 30s");
    expect(out).toContain("**routing:** floor cheap (config floors), marginal-cost auto (via learned score 0.750 (n=6) over api:static 0.100)");
    expect(out).toContain("**route deviation:** api:metered learned score 0.75 (n=6) vs static api:static 0.1");
  });
});


test("test: the report's review row for an approval that closed carried materials names the resolved fingerprints beside the reviewer and an approval that carried none prints no resolved list, so a report that renders the approval without the closure it certified fails", async () => {
  const repo = makeRepo({ "keep.txt": "x\n" });
  const journal = Journal.create(repo, "run-closure");
  const resolved = ["review:material|src/pointer.ts|register", "review:material|src/model.ts|reconcile"];
  for (const [taskId, ids] of [["T1", resolved], ["T2", []]] as const) {
    journal.append("task-dispatch", taskId, { adapter: "codex", model: "gpt-5" });
    journal.append("gate-result", taskId, {
      gate: "review", pass: true, reviewer: "claude-code:opus", resolved: ids,
      details: "reviewer claude-code:opus (vendor: anthropic; provider: anthropic): approved",
    });
  }
  const md = await report(["run-closure", "--md"], repo);
  const rows = md.split("\n").filter((line) => line.includes("- review: pass"));
  expect(rows).toHaveLength(2);
  expect(rows[0]).toContain("reviewer claude-code:opus");
  expect(rows[0]).toContain("approved");
  for (const id of resolved) expect(rows[0]).toContain(id);
  expect(rows[1]).toContain("approved");
  expect(rows[1]).not.toContain("resolved:");
});

// OBS-1201: a hundred-second journal whose buckets are known by construction. Gate rows are journaled
// when their round settles (acceptance, review and test share t70), so each span is anchored at its
// gate's first phase-start. The test gate's measured 43s includes the 3s it queued for its command
// (t17–t20, under T2's worker), so its service is t20–t60. Every copy below would move a bucket if
// it were counted.
describe("OBS-1201 disjoint wall budget", () => {
  const t = (s: number) => new Date(Date.parse("2026-09-28T00:00:00.000Z") + s * 1_000).toISOString();
  const graph = validateGraph({
    version: 1,
    spec: { source: "prd", paths: ["wall-budget"], hash: "wall-budget" },
    tasks: ["T1", "T2"].map((id) => ({ id, title: `task ${id}`, goal: `task ${id}`, shape: "implement", complexity: 3, acceptance: ["a"], status: "done" })),
  });
  const copies: JournalEvent[] = [
    { ts: t(80), event: "gate-result", taskId: "T2", data: { gate: "test", pass: true, reused: true, durationMs: 43_000, evidenceReceipt: { invocationId: "n-test" } } },
    { ts: t(85), event: "gate-result", taskId: "T1", data: { gate: "test", pass: true, replayedFromAttempt: 0, durationMs: 43_000, nonce: "n-test" } },
    { ts: t(88), event: "gate-result", taskId: "T2", data: { gate: "build", pass: true, durationMs: 5_000, nonce: "n-build" } },
  ];
  const journal: JournalEvent[] = [
    { ts: t(0), event: "run-start", data: { baseRef: "base", graphDefinitionHash: graphDefinitionHash(graph) } },
    { ts: t(0), event: "task-dispatch", taskId: "T1", data: { assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "cheap" }, attempt: 0, workerDispatchOrdinal: 0 } },
    { ts: t(0), event: "worker-launch", taskId: "T1", data: { attempt: 0 } },
    { ts: t(5), event: "task-dispatch", taskId: "T2", data: { assignment: { adapter: "fake", model: "fake-2", channel: "sub", tier: "cheap" }, attempt: 0, workerDispatchOrdinal: 0 } },
    { ts: t(5), event: "worker-launch", taskId: "T2", data: { attempt: 0 } },
    { ts: t(17), event: "worker-result", taskId: "T1", data: { ok: true } },
    { ts: t(17), event: "phase-start", taskId: "T1", data: { phase: "gates" } },
    { ts: t(17), event: "phase-start", taskId: "T1", data: { phase: "gate:test", gate: "test" } },
    { ts: t(17), event: "suite-wait", taskId: "T1", data: { count: 1, gate: "test" } },
    { ts: t(19), event: "suite-wait", taskId: "T1", data: { count: 2, gate: "test" } },
    { ts: t(20), event: "worker-result", taskId: "T2", data: { ok: true } },
    { ts: t(20), event: "phase-start", taskId: "T1", data: { phase: "gate:test", gate: "test", admitted: true } },
    { ts: t(50), event: "suite-wait", taskId: "T2", data: { count: 1 } },
    { ts: t(60), event: "phase-start", taskId: "T1", data: { phase: "judge", gate: "acceptance" } },
    { ts: t(60), event: "phase-start", taskId: "T1", data: { phase: "review", gate: "review" } },
    { ts: t(70), event: "gate-result", taskId: "T1", data: { gate: "acceptance", pass: true, durationMs: 10_000 } },
    { ts: t(70), event: "gate-result", taskId: "T1", data: { gate: "review", pass: true, durationMs: 8_000 } },
    { ts: t(70), event: "gate-result", taskId: "T1", data: { gate: "test", pass: true, durationMs: 43_000, nonce: "n-test" } },
    { ts: t(75), event: "suite-admitted", taskId: "T2", data: {} },
    { ts: t(75), event: "phase-start", taskId: "T2", data: { phase: "gates" } },
    { ts: t(75), event: "phase-start", taskId: "T2", data: { phase: "gate:build", gate: "build" } },
    { ts: t(80), event: "gate-result", taskId: "T2", data: { gate: "build", pass: true, durationMs: 5_000, nonce: "n-build" } },
    ...copies,
    { ts: t(90), event: "exit-cause", data: { cause: "deliberate", signal: "SIGTERM" } },
    { ts: t(95), event: "task-approved", taskId: "T2", data: { by: "operator", reason: "outside the engagement" } },
    { ts: t(100), event: "run-resume", data: { pid: 1 } },
    { ts: t(100), event: "run-end", data: { done: ["T1", "T2"], failed: [], human: [], blocked: [], pending: [] } },
  ];
  const seconds = (text: string) => text.trim().split(/\s+/u)
    .reduce((sum, part) => sum + Number(part.slice(0, -1)) * (part.endsWith("h") ? 3_600 : part.endsWith("m") ? 60 : 1), 0);
  // The same parse for every surface: "<bucket>[:**] <span> (<pct>%) · task-time <span>".
  const bucketsOf = (out: string) => Object.fromEntries(WALL_PRIORITY.map((bucket) => {
    const match = new RegExp(`(?:^|[\\s*])${bucket}(?::\\*\\*)?\\s+(\\d[\\dhms ]*?) \\(\\d+%\\) · task-time (\\d[\\dhms ]*?)(?: ·|$)`, "mu").exec(out);
    // A bucket that is named only when it holds something is absent here, never a zero this test would miss.
    if (!match) return [bucket, undefined];
    return [bucket, { exposed: seconds(match[1]!), task: seconds(match[2]!) }];
  }).filter((entry): entry is [WallBucket, { exposed: number; task: number }] => entry[1] !== undefined));
  const zero = Object.fromEntries(WALL_PRIORITY.map((bucket) => [bucket, 0])) as Record<WallBucket, number>;
  const residualOf = (out: string) => seconds(/residual(?::\*\*)?\s+(\d[\dhms ]*?) \(\d+%\)/mu.exec(out)![1]!);

  test("production report/status partitions a hundred-second journal as interruption10 test40 semantics10 worker20 queue5 other-gate5 residual10 versus concurrent task-hours, so copied evidence adding service or wall buckets exceeding one hundred fails", async () => {
    const repo = makeRepo({ "keep.txt": "x\n" });
    saveGraph(repo, graph);
    const j = Journal.create(repo, "run-wall");
    writeFileSync(join(j.dir, "journal.jsonl"), journal.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const surfaces = {
      text: await report(["run-wall"], repo),
      md: await report(["run-wall", "--md"], repo),
      status: await status(["run-wall"], repo),
    };
    for (const [surface, out] of Object.entries(surfaces)) {
      const buckets = bucketsOf(out);
      expect(Object.fromEntries(Object.entries(buckets).map(([b, v]) => [b, v.exposed])), surface).toEqual({
        interruption: 10, test: 40, acceptance: 10, review: 0, worker: 20, queue: 5, "other-gate": 5,
      });
      expect(residualOf(out), surface).toBe(10);
      // Exposed wall is disjoint: it sums to the hundred-second window, never more.
      expect(Object.values(buckets).reduce((sum, v) => sum + v.exposed, 0) + residualOf(out), surface).toBe(100);
      // Task-time keeps concurrent service apart: two workers, two waits, acceptance beside review.
      expect(Object.fromEntries(Object.entries(buckets).map(([b, v]) => [b, v.task])), surface).toEqual({
        interruption: 10, test: 40, acceptance: 10, review: 8, worker: 32, queue: 28, "other-gate": 5,
      });
      expect(Object.values(buckets).reduce((sum, v) => sum + v.task, 0), surface).toBeGreaterThan(100);
      expect(out, surface).toContain("fresh 4 · replay 2 · reuse 1 · unknown 0");
    }
    expect(surfaces.md).toMatch(/\*\*window:\*\* 1m 40s — each instant counted once, by priority interruption › host-sleep › test › acceptance › judge › review › worker › queue › no-verdict › other-gate › baseline-wait › operator-wait › residual/u);
    expect(surfaces.status).toContain("wall budget 1m 40s");

    // The copies are inert: removing them changes no span, only the evidence tally.
    const without = wallBudget(journal.filter((e) => !copies.includes(e)))!;
    const withCopies = wallBudget(journal)!;
    expect(withCopies.exposedMs).toEqual(without.exposedMs);
    expect(withCopies.taskMs).toEqual(without.taskMs);
    expect(without.evidence).toEqual({ fresh: 4, replay: 0, reuse: 0, unknown: 0, noVerdict: 0 });
    expect(withCopies.wallMs).toBe(100_000);
  });

  // CG1: the lead is read off the SAME partition — never the task-time sum (2m 13s here) posing as elapsed.
  test("status and report lead using finished/time/needs-you facts from the existing hundred-second wall partition; plain output fits configured 80 or 110 columns and retains graph-comparability tip-verdict or supersession facts rather than summing concurrent task time into elapsed time", async () => {
    const repo = makeRepo({ "keep.txt": "x\n" });
    saveGraph(repo, graph);
    const j = Journal.create(repo, "run-wall");
    const ended = journal.map((e) => e.event === "run-end" ? { ...e, data: { ...e.data, tipVerify: "passed" } } : e);
    writeFileSync(join(j.dir, "journal.jsonl"), [...ended, { ts: t(101), event: "superseded", data: { by: "run-next" } }].map((e) => JSON.stringify(e)).join("\n") + "\n");
    const time = "time 1m 40s wall, each instant once: test 40s · worker 20s · interruption 10s";

    const text = (await report(["run-wall"], repo)).split("\n");
    const md = (await report(["run-wall", "--md"], repo)).split("\n");
    // A close claiming a pass with no verification rows fails the plain cockpit reading.
    // Markdown has no completed verification cycle to cite.
    expect(text.slice(0, 3)).toEqual([
      "finished 2/2 done · tip verify failed · end-to-end first pass 0/2",
      time,
      "needs you: outstanding 0 · 0 parked · 0 failed",
    ]);
    expect(md.slice(0, 3)).toEqual(["- finished 2/2 done · tip verify absent · end-to-end first pass 0/2",
      `- ${time}`, "- needs you: outstanding 0 · 0 parked · 0 failed"]);
    expect(md.join("\n")).toContain("**verification:** absent");
    // --bundle's receipt follows the lead on both report surfaces, never pushing needs you off line three.
    const bundlePath = join(j.dir, "bundle.json");
    const bundled = { text: (await report(["run-wall", "--bundle", bundlePath], repo)).split("\n"), md: (await report(["run-wall", "--md", "--bundle", bundlePath], repo)).split("\n") };
    expect(bundled.text.slice(0, 4)).toEqual([...text.slice(0, 3), `wrote proof bundle → ${bundlePath}`]);
    expect(bundled.md.slice(0, 6)).toEqual([...md.slice(0, 4), `wrote proof bundle → ${bundlePath}`, "# tickmarkr engagement"]);
    for (const out of [text, md]) {
      expect(out.join("\n")).not.toContain("2m 13s"); // the concurrent task-time sum is never the elapsed time
      expect(out.join("\n")).toMatch(/superseded by:?\*{0,2} run-next/u);
    }

    // A baseline for --compare that records no environment identity (its caveat is the widest compare row),
    // and a bundle path long enough to overflow either width.
    writeFileSync(join(Journal.create(repo, "run-wall-base").dir, "journal.jsonl"), journal.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const longBundle = join(j.dir, `proof-bundle-${"x".repeat(96)}.json`);
    for (const columns of [80, 110]) {
      const cols = Object.getOwnPropertyDescriptor(process.stdout, "columns");
      Object.defineProperty(process.stdout, "columns", { configurable: true, value: columns });
      try {
        const lines = (await status(["run-wall"], repo)).split("\n");
        // EVERY plain row fits the configured width: the lead, the header, each task row and summary, the wall section.
        for (const line of lines) expect(cellWidth(line), `${columns}: ${line}`).toBeLessThanOrEqual(columns);
        // finished, time and needs you are the first three physical lines at every width; the lead keeps every
        // fact whole: at 80 columns the supersession fact moves to a continuation row AFTER them, never dropped.
        const headerAt = lines.findIndex((line) => line.startsWith("tickmarkr status"));
        expect(lines.slice(0, headerAt), `${columns}`).toEqual([
          columns === 80
            ? "finished 2/2 done · tip verify passed · end-to-end first pass 0/2"
            : "finished 2/2 done · tip verify passed · end-to-end first pass 0/2 · superseded by run-next",
          time,
          "needs you: outstanding 0 · 0 parked · 0 failed",
          ...(columns === 80 ? ["  finished: superseded by run-next"] : []),
        ]);
        expect(lines.some((line) => line.startsWith("  wall budget 1m 40s")), `${columns}`).toBe(true);
        // The header the lead sits above, read back across its wrapped rows, keeps every comparability, supersession and verdict fact.
        const header = lines.slice(headerAt, lines.findIndex((line) => line.startsWith("  gates:"))).join(" ").replace(/\s+/gu, " ");
        expect(header).toContain("superseded by run-next");
        expect(header).toContain("verify passed");
        expect(header).not.toContain("graph not comparable");
        // Report text holds the same width over its COMPLETE output — the lead, the engagement-local telemetry
        // heading and the wall window row each wrap beneath their own indent, never dropping a fact.
        const plain = (await report(["run-wall"], repo)).split("\n");
        for (const line of plain) expect(cellWidth(line), `${columns}: ${line}`).toBeLessThanOrEqual(columns);
        expect(plain.slice(0, 3).map((line) => line.split(" ")[0]), `${columns}`).toEqual(["finished", "time", "needs"]);
        const whole = plain.join(" ").replace(/\s+/gu, " ");
        expect(whole).toContain("engagement summary — audit trail: engagement-local telemetry, attempts restart at every resume");
        expect(whole).toContain(`window 1m 40s — each instant counted once, by priority ${WALL_PRIORITY.join(" › ")} › residual; task-time sums concurrent spans`);
        expect(whole).toContain("superseded by run-next");
        // --bundle's receipt and --compare's output are rows of the same complete output: a receipt naming a
        // long path and the comparability caveat each wrap within the width, after the lead, no fact dropped.
        const extras = (await report(["run-wall", "--bundle", longBundle, "--compare", "run-wall-base"], repo)).split("\n");
        for (const line of extras) expect(cellWidth(line), `${columns}: ${line}`).toBeLessThanOrEqual(columns);
        expect(extras.slice(0, 3).map((line) => line.split(" ")[0]), `${columns}`).toEqual(["finished", "time", "needs"]);
        const receiptAt = extras.findIndex((line) => line.startsWith("wrote proof bundle → "));
        expect(receiptAt, `${columns}`).toBeGreaterThanOrEqual(3);
        expect(receiptAt, `${columns}`).toBeLessThan(extras.indexOf("tickmarkr engagement — run-wall"));
        const squeezed = extras.join("").replace(/\s+/gu, "");
        expect(squeezed).toContain(`wroteproofbundle→${longBundle}`.replace(/\s+/gu, ""));
        expect(squeezed).toContain("comparabilitycaveat—oneorbothrunslackarecordedenvironmentidentity;notapples-to-apples");
      } finally {
        if (cols) Object.defineProperty(process.stdout, "columns", cols);
        else delete (process.stdout as { columns?: number }).columns;
      }
    }

    // needs you reads the CURRENT lifecycle: a run-end naming a park and a failure the task rows never
    // wrote counts both, and a later merge after the resume moves its task on.
    const summaryOnly = makeRepo({ "keep.txt": "x\n" });
    saveGraph(summaryOnly, graph);
    const summaryRows: JournalEvent[] = [
      journal[0]!, journal[1]!, journal[3]!,
      { ts: t(10), event: "run-end", data: { done: [], failed: ["T2"], human: ["T1"], blocked: [], pending: [] } },
    ];
    const sj = Journal.create(summaryOnly, "run-summary");
    writeFileSync(join(sj.dir, "journal.jsonl"), summaryRows.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const needsYou = async () => [
      (await report(["run-summary"], summaryOnly)).split("\n")[2],
      (await report(["run-summary", "--md"], summaryOnly)).split("\n")[2],
      (await status(["run-summary"], summaryOnly)).split("\n")[2],
    ];
    expect(await needsYou()).toEqual(["needs you: outstanding 0 · 1 parked · 1 failed", "- needs you: outstanding 0 · 1 parked · 1 failed", "needs you: outstanding 0 · 1 parked · 1 failed"]);
    appendFileSync(join(sj.dir, "journal.jsonl"), [
      { ts: t(20), event: "run-resume", data: { pid: 2 } },
      { ts: t(21), event: "task-done", taskId: "T1", data: {} },
      { ts: t(22), event: "merge", taskId: "T1", data: { commit: "d".repeat(40) } },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    expect(await needsYou()).toEqual(["needs you: outstanding 0 · 0 parked · 1 failed", "- needs you: outstanding 0 · 0 parked · 1 failed", "needs you: outstanding 0 · 0 parked · 1 failed"]);

    // A recompiled graph is claimed as such in the lead, never tallied against the new graph.
    saveGraph(repo, validateGraph({ ...graph, tasks: [...graph.tasks, { ...graph.tasks[0]!, id: "T3", title: "task T3" }] }));
    const incomparable = (await status(["run-wall"], repo)).split("\n");
    expect(incomparable[0]).toMatch(/^finished graph not comparable · tip verify unavailable/u);
    expect(incomparable.find((line) => line.startsWith("tickmarkr status"))).toContain("graph not comparable");
  });

  test("a merge-candidate test row places its selected run at the gate's first phase-start and its full suite at the row, so a span read back from the row alone swallows the judge that ran between them", () => {
    const b = wallBudget([
      { ts: t(0), event: "run-start", data: {} },
      { ts: t(0), event: "phase-start", taskId: "T1", data: { phase: "gates" } },
      { ts: t(0), event: "phase-start", taskId: "T1", data: { phase: "gate:test", gate: "test" } },
      { ts: t(5), event: "phase-start", taskId: "T1", data: { phase: "judge", gate: "acceptance" } },
      { ts: t(8), event: "gate-result", taskId: "T1", data: { gate: "acceptance", pass: true, durationMs: 3_000 } },
      { ts: t(10), event: "gate-provisioned", taskId: "T1", data: { gate: "build", durationMs: 2_000 } },
      { ts: t(10), event: "phase-start", taskId: "T1", data: { phase: "gate:test", gate: "test" } },
      { ts: t(30), event: "gate-result", taskId: "T1", data: { gate: "test", pass: true, fullSuite: true, durationMs: 25_000, selectedDurationMs: 5_000, fullDurationMs: 20_000, nonce: "n-full" } },
      { ts: t(30), event: "run-end", data: {} },
    ])!;
    expect(b.exposedMs).toEqual({ ...zero, test: 25_000, acceptance: 3_000, "other-gate": 2_000 });
    expect(b.residualMs).toBe(0);
    expect(b.evidence).toEqual({ fresh: 2, replay: 0, reuse: 0, unknown: 0, noVerdict: 0 });
  });

  test("time spent on a seat that gave no verdict, a host sleep, a wait for the starting test run, a wait for the operator and the final check each land in their own bucket, and nothing is left over (TIMING-REPORT-ATTRIBUTION-2360)", () => {
    const at = (s: number) => Date.parse(t(s));
    const rows: JournalEvent[] = [
      { ts: t(0), event: "run-start", data: {} },
      { ts: t(0), event: "worker-launch", taskId: "T1", data: { attempt: 0 } },
      { ts: t(10), event: "worker-result", taskId: "T1", data: { ok: true } },
      { ts: t(10), event: "baseline-wait", taskId: "T1", data: { baseRef: "base" } },
      { ts: t(15), event: "phase-start", taskId: "T1", data: { phase: "gates" } },
      // Acceptance runs its named tests for 6 s, loses a judge for 4 s, then a second judge decides in 5 s.
      { ts: t(15), event: "phase-start", taskId: "T1", data: { phase: "judge", gate: "acceptance" } },
      { ts: t(30), event: "gate-result", taskId: "T1", data: { gate: "acceptance", pass: true, durationMs: 15_000, invocations: [{ channel: "a", durationMs: 4_000 }, { channel: "b", durationMs: 5_000 }] } },
      // A review that timed out is journaled as skipped, with the time it spent. The host slept for 7 s of it,
      // and two clocks recorded that one sleep.
      { ts: t(30), event: "phase-start", taskId: "T1", data: { phase: "review", gate: "review" } },
      { ts: t(45), event: "host-suspend", taskId: "T1", data: { kind: "host-suspend", from: at(37), to: at(45), wallMs: 8_000, monoMs: 1_000, subtractedMs: 7_000 } },
      { ts: t(45), event: "host-suspend", taskId: "T1", data: { kind: "host-suspend", from: at(38), to: at(45), wallMs: 7_000, monoMs: 0, subtractedMs: 7_000 } },
      { ts: t(45), event: "host-poll-overdue", taskId: "T1", data: { kind: "unknown", from: at(44), to: at(45), subtractedMs: 0 } },
      { ts: t(50), event: "gate-result", taskId: "T1", data: { gate: "review", skipped: true, noVerdict: true, infra: true, cause: "timeout", durationMs: 20_000, invocations: [{ channel: "a", durationMs: 20_000 }] } },
      { ts: t(50), event: "approval-window-start", data: { parked: ["T1"] } },
      { ts: t(56), event: "task-approved", taskId: "T1", data: {} },
      { ts: t(56), event: "phase-start", taskId: "T1", data: { phase: "review", gate: "review" } },
      { ts: t(64), event: "gate-result", taskId: "T1", data: { gate: "review", pass: true, durationMs: 8_000, invocations: [{ channel: "a", durationMs: 8_000 }] } },
      // The merged candidate's job: 3 s of checkout and build, then its tests. Its first try decided nothing.
      { ts: t(64), event: "phase-start", taskId: "T1", data: { phase: "gate:test", gate: "test", candidate: true } },
      { ts: t(70), event: "candidate-job-observed", taskId: "T1", data: { gates: [{ gate: "build" }, { gate: "test", pass: false, meta: { durationMs: 3_000 } }] } },
      { ts: t(80), event: "gate-result", taskId: "T1", data: { gate: "test", pass: true, fullSuite: true, testExecution: "executed", executionKey: "x", nonce: "n", durationMs: 7_000 } },
      { ts: t(80), event: "merge", taskId: "T1", data: { commit: "c" } },
      { ts: t(80), event: "tip-verify-start", data: { gates: ["build", "test"] } },
      { ts: t(90), event: "tip-verify", data: { gate: "build", pass: true } },
      { ts: t(90), event: "tip-verify", data: { gate: "test", pass: true } },
      { ts: t(90), event: "run-end", data: { done: ["T1"] } },
    ];
    const b = wallBudget(rows)!;
    expect(b.exposedMs).toEqual({ ...zero, worker: 10_000, "baseline-wait": 5_000, acceptance: 6_000, judge: 5_000,
      "no-verdict": 4_000 + 13_000, "host-sleep": 7_000, "operator-wait": 6_000, review: 8_000, test: 3_000 + 7_000 + 10_000, "other-gate": 6_000 });
    expect(b.residualMs).toBe(0);
    expect(b.taskMs["host-sleep"]).toBe(7_000);
    // The candidate's second job starts where the first ended, so no second is counted for both.
    expect(b.taskMs["other-gate"]).toBe(6_000);
    expect(b.evidence).toEqual({ fresh: 3, replay: 0, reuse: 0, unknown: 0, noVerdict: 1 });
    expect(b.fullTests).toEqual({ runs: 3, final: 1, merged: 1 });
    const facts = Object.fromEntries(wallBudgetFacts(b));
    expect(facts["no-verdict"]).toBe("17s (19%) · task-time 24s");
    expect(facts["gate evidence"]).toBe("fresh 3 · replay 0 · reuse 0 · unknown 0 · no verdict 1");
    expect(facts["full test runs"]).toBe("3 (1 for the final check) for 1 merged task · 3.00 per task");

    // Acceptance waiting for the test slot, beside a review, is a queue: its wait names no gate because two are open.
    const queued = wallBudget([
      { ts: t(0), event: "run-start", data: {} },
      { ts: t(0), event: "phase-start", taskId: "T1", data: { phase: "judge", gate: "acceptance", parallel: true } },
      { ts: t(0), event: "phase-start", taskId: "T1", data: { phase: "review", gate: "review", parallel: true } },
      { ts: t(0), event: "suite-wait", taskId: "T1", data: { count: 1 } },
      { ts: t(30), event: "suite-admitted", taskId: "T1", data: {} },
      { ts: t(40), event: "gate-result", taskId: "T1", data: { gate: "acceptance", pass: true, durationMs: 40_000, invocations: [{ channel: "a", durationMs: 4_000 }] } },
      { ts: t(40), event: "gate-result", taskId: "T1", data: { gate: "review", pass: true, durationMs: 5_000 } },
      { ts: t(40), event: "run-end", data: {} },
    ])!;
    expect(queued.taskMs).toEqual({ ...zero, queue: 30_000, acceptance: 6_000, judge: 4_000, review: 5_000 });

    // A gate that never ran, a carried final check and a reused test run still add nothing.
    const idle = wallBudget([
      { ts: t(0), event: "run-start", data: {} },
      { ts: t(1), event: "phase-start", taskId: "T1", data: { phase: "review", gate: "review" } },
      { ts: t(2), event: "gate-result", taskId: "T1", data: { gate: "review", skipped: true, durationMs: 1_000, details: "skipped: below the threshold" } },
      { ts: t(3), event: "gate-result", taskId: "T1", data: { gate: "test", pass: true, reused: true, testExecution: "reused" } },
      { ts: t(4), event: "tip-verify-start", data: { cached: true } },
      { ts: t(4), event: "tip-verify-cached", data: {} },
      { ts: t(4), event: "tip-verify", data: { gate: "test", pass: true, cached: true } },
      { ts: t(5), event: "run-end", data: {} },
    ])!;
    expect(idle.exposedMs).toEqual(zero);
    expect(idle.fullTests).toEqual({ runs: 0, final: 0, merged: 0 });
    expect(wallBudgetFacts(idle).map(([label]) => label)).not.toContain("no-verdict");
  });

  test("every execution of the full tests is counted once and a judge call is thrown away only when nobody used its answer", () => {
    const run = (...rows: Array<[number, string, JournalEvent["data"], string?]>) => wallBudget([
      { ts: t(0), event: "run-start", data: {} },
      ...rows.map(([s, event, data, taskId]) => ({ ts: t(s), event, data, ...(taskId ? { taskId } : {}) })),
      { ts: t(40), event: "run-end", data: {} },
    ])!;
    // A dirty checkout refuses the test before it starts.
    expect(run([5, "gate-result", { gate: "test", pass: false, testExecution: "unexecuted", durationMs: 1_000 }, "T1"]).fullTests.runs).toBe(0);
    // A rerun inside one gate, or inside the final check, settles into one row.
    const full = { gate: "test", pass: true, fullSuite: true, durationMs: 1_000 };
    expect(run([5, "gate-result", { ...full, runnerInfraRerun: { count: 1 } }, "T1"]).fullTests.runs).toBe(2);
    expect(run([3, "test-rerun-admitted", { gate: "test" }, "T1"], [5, "gate-result", full, "T1"], [9, "gate-result", full, "T1"]).fullTests.runs).toBe(3);
    const final = run([5, "tip-verify-start", {}], [20, "tip-verify", { gate: "test", pass: true, details: "runner-infra rerun after waiting 5ms for a calm load window: exit 0" }]);
    expect(final.fullTests).toEqual({ runs: 2, final: 2, merged: 0 });
    // A scripted test names each start by its receipt, whatever its row says; one that was refused never started.
    const started = (...kinds: string[]) => ({ gate: "test", exitCode: 1, evidenceReceipts: kinds.map((kind, i) => ({ nonce: `n${i}`, termination: { kind } })) });
    const tipOf = (data: JournalEvent["data"]) => run([5, "tip-verify-start", {}], [20, "tip-verify-failed", data]);
    expect(tipOf(started("exit", "signal")).fullTests).toEqual({ runs: 2, final: 2, merged: 0 });
    expect(tipOf(started("not-started", "exit")).fullTests.runs).toBe(1);
    expect(tipOf({ ...started("exit", "not-started"), evidenceAbsence: "not-started" }).fullTests.runs).toBe(1);
    // A manifested run whose first try never got past its listing ran the tests once; one that did ran them twice.
    const listed = (...nonces: string[]) => ({ ...full, runnerInfraRerun: { count: 1 }, evidenceReceipts: nonces.map((nonce) => ({ nonce, termination: { kind: "exit" } })) });
    const reruns = (data: JournalEvent["data"]) => run([3, "test-rerun-admitted", { gate: "test" }, "T1"], [5, "gate-result", data, "T1"]).fullTests.runs;
    expect(reruns(listed("a-listing", "b-listing", "b"))).toBe(1);
    expect(reruns(listed("a-listing", "a", "b-listing", "b"))).toBe(2);
    expect(reruns({ ...listed("a-listing", "a", "b-listing"), testExecution: "unexecuted" })).toBe(1);
    // A green that no longer describes the checkout is set aside, but the run behind it took its time.
    const stale = run([0, "phase-start", { gate: "test" }, "T1"], [10, "gate-result", { ...full, pass: false, skipped: true, staleProof: true, infra: true, durationMs: 10_000 }, "T1"],
      [10, "phase-start", { gate: "test" }, "T1"], [20, "gate-result", { ...full, durationMs: 10_000 }, "T1"]);
    expect([stale.fullTests.runs, stale.taskMs]).toEqual([2, { ...zero, test: 20_000 }]);
    // So did a rerun of the known failing file that broke off and left the verdict to the full run.
    const broke = run([0, "phase-start", { gate: "test" }, "T1"], [12, "gate-result", { gate: "test", skipped: true, infra: true, selectedTests: ["a.test.ts"], durationMs: 12_000,
      evidenceReceipts: [{ nonce: "a-listing", termination: { kind: "exit" } }, { nonce: "a", termination: { kind: "signal" } }] }, "T1"],
      [12, "phase-start", { gate: "test" }, "T1"], [22, "gate-result", { ...full, durationMs: 10_000 }, "T1"]);
    expect([broke.fullTests.runs, broke.taskMs]).toEqual([1, { ...zero, test: 22_000 }]);
    // A candidate that stopped at its build ran no tests, and the build took its time.
    const unbuilt = run([15, "candidate-job-observed", { gates: [{ gate: "build", pass: false, meta: { durationMs: 12_000 } }] }, "T1"]);
    expect([unbuilt.fullTests.runs, unbuilt.taskMs]).toEqual([0, { ...zero, "other-gate": 12_000 }]);
    // A judge whose ruling must wait for an independent one was still asked.
    const parked = run([0, "phase-start", { phase: "judge" }, "T1"], [20, "gate-result", { gate: "acceptance", pass: false, skipped: true, gateOwed: "acceptance", durationMs: 20_000,
      invocations: [{ role: "judge", channel: "codex:x", durationMs: 20_000 }], judgeDisagreement: { primary: "codex:x", outcome: "no adjudicator is available" } }, "T1"]);
    expect(parked.taskMs).toEqual({ ...zero, judge: 20_000 });
    // A runner that could not even list its files ran none of them.
    expect(tipOf({ gate: "test", exitCode: 1, evidenceReceipts: [{ nonce: "n-listing", termination: { kind: "exit" } }] }).fullTests.runs).toBe(0);
    const refused = tipOf({ gate: "test", exitCode: -1, evidenceAbsence: "provenance-refused" });
    expect(refused.fullTests.runs).toBe(0);
    expect(refused.exposedMs).toEqual({ ...zero, "other-gate": 15_000 });
    expect(run([5, "candidate-job-observed", { gates: [{ gate: "test", pass: false, meta: { testExecution: "unexecuted", durationMs: 9 } }] }, "T1"]).fullTests.runs).toBe(0);
    // A wait for the test slot inside a merged candidate's job is queue, and only queue.
    expect(run([0, "phase-start", { gate: "test", candidate: true }, "T1"], [1, "suite-wait", {}, "T1"], [10, "suite-admitted", {}, "T1"],
      [20, "gate-result", { ...full, executionKey: "x", durationMs: 10_000 }, "T1"]).taskMs).toEqual({ ...zero, queue: 9_000, "other-gate": 1_000, test: 10_000 });
    // A final check that ran only lint, or carried its test verdict, spent no test time.
    const lint = run([5, "tip-verify-start", {}], [25, "tip-verify", { gate: "test", pass: true, cached: true }], [25, "tip-verify", { gate: "lint", pass: true }]);
    expect(lint.exposedMs).toEqual({ ...zero, "other-gate": 20_000 });
    expect(lint.fullTests.runs).toBe(0);
    const judged = (data: JournalEvent["data"]) => run([10, "phase-start", { gate: "acceptance" }, "T1"],
      [30, "gate-result", { gate: "acceptance", durationMs: 20_000, invocations: [{ durationMs: 8_000 }, { durationMs: 12_000 }], ...data }, "T1"]).exposedMs;
    expect(judged({ pass: true, judgment: {} })).toEqual({ ...zero, "no-verdict": 8_000, judge: 12_000 });
    expect(judged({ pass: false, infra: true, unparseable: true })).toEqual({ ...zero, "no-verdict": 20_000 });
    expect(judged({ pass: true, judgment: {}, adjudication: { primary: "a", adjudicator: "b", agreed: true } })).toEqual({ ...zero, judge: 20_000 });
    // Two readable rulings that disagree wait for a person; both seats still did their work. An unreadable second one did not.
    const dispute = (outcome: string, adjudicator?: string) => judged({ pass: false, infra: true, judgeDisagreement: { primary: "a", adjudicator, outcome } });
    expect(dispute("the adjudicating judge split from the fresh ruling", "b")).toEqual({ ...zero, judge: 20_000 });
    expect(dispute("the adjudicating judge returned no readable verdict", "b")).toEqual({ ...zero, judge: 8_000, "no-verdict": 12_000 });
    expect(dispute("no distinct eligible judge is available")).toEqual({ ...zero, "no-verdict": 8_000, judge: 12_000 });
    // A command check that fails on the way to the next judge settles the row: the judge before it is used only if it could be read.
    const seats = (data: JournalEvent["data"]) => run([10, "gate-result", { gate: "acceptance", pass: false, durationMs: 10_000, invocations: [{ channel: "a", durationMs: 8_000 }], ...data }, "T1"]).taskMs;
    expect(seats({ oracles: [{ criterion: "c" }] })).toEqual({ ...zero, "no-verdict": 8_000, acceptance: 2_000 });
    expect(seats({ infra: true, judgeDisagreement: { primary: "a", adjudicator: "b", outcome: "the adjudicating judge returned no readable verdict" } })).toEqual({ ...zero, judge: 8_000, acceptance: 2_000 });
    // A merged candidate's tests ended before its next command began, so they hide nothing that ran beside that one.
    const command = (gate: string) => ({ opening: { gate } });
    expect(run([0, "phase-start", { gate: "test", candidate: true }, "T1"], [0, "stack-job-start", {}, "T1"], [0, "stack-invocation", command("build"), "T1"],
      [1, "stack-invocation", command("test"), "T1"], [11, "stack-invocation", command("lint"), "T1"], [11, "phase-start", { gate: "review" }, "T2"],
      [31, "gate-result", { ...full, executionKey: "x", durationMs: 10_000 }, "T1"], [31, "gate-result", { gate: "review", pass: true, durationMs: 20_000 }, "T2"]).exposedMs)
      .toEqual({ ...zero, test: 10_000, review: 20_000, "other-gate": 1_000 });
    // The commands of one final check are journaled together, and each says how long it took.
    expect(run([0, "tip-verify-start", {}], [30, "tip-verify", { gate: "build", pass: true, durationMs: 12_000 }], [30, "tip-verify", { gate: "test", pass: true, durationMs: 5_000 }],
      [30, "tip-verify", { gate: "lint", pass: true, durationMs: 11_000 }], [30, "tip-verify-failed", { gate: "integration", cmd: "", exitCode: 1 }]).exposedMs).toEqual({ ...zero, test: 5_000, "other-gate": 25_000 });
    // A command noticed late that the host had slept; the kernel knows when it did.
    expect(run([0, "phase-start", { gate: "review" }, "T1"], [33, "host-slept", { start: Date.parse(t(0)), wake: Date.parse(t(30)), durationMs: 30_000 }],
      [33, "host-suspend", { from: Date.parse(t(0)), to: Date.parse(t(33)), subtractedMs: 30_000 }, "T1"], [40, "gate-result", { gate: "review", pass: true, durationMs: 40_000 }, "T1"]).exposedMs)
      .toEqual({ ...zero, "host-sleep": 30_000, review: 10_000 });
    // The host slept while everyone waited for the operator, and only the kernel's record shows it.
    expect(run([0, "approval-window-start", {}, "T1"], [30, "host-slept", { start: Date.parse(t(10)), wake: Date.parse(t(30)), durationMs: 20_000 }], [40, "approval-window-expired", {}, "T1"]).exposedMs)
      .toEqual({ ...zero, "host-sleep": 20_000, "operator-wait": 20_000 });
    // Waits after the tests, or between two judges, never eat into what was measured.
    expect(run([0, "phase-start", { gate: "test", candidate: true }, "T1"], [10, "suite-wait", {}, "T1"], [30, "suite-admitted", {}, "T1"],
      [31, "gate-result", { ...full, executionKey: "x", durationMs: 10_000 }, "T1"]).taskMs).toEqual({ ...zero, queue: 20_000, "other-gate": 1_000, test: 10_000 });
    expect(run([0, "phase-start", { gate: "acceptance" }, "T1"], [9, "suite-wait", { gate: "acceptance" }, "T1"], [17, "phase-start", { gate: "acceptance", admitted: true }, "T1"],
      [30, "gate-result", { gate: "acceptance", pass: true, judgment: {}, durationMs: 30_000, invocations: [{ durationMs: 8_000 }, { durationMs: 12_000 }] }, "T1"]).taskMs)
      .toEqual({ ...zero, queue: 8_000, "no-verdict": 8_000, judge: 12_000, acceptance: 2_000 });
  });
});

// D-639: a wait is the test gate's queue, never a sibling semantic gate's, and a long wait history is
// swept once — not doubled per wait.
describe("OBS-1201 queue subtraction (D-639)", () => {
  const t = (s: number) => new Date(Date.parse("2026-09-28T00:00:00.000Z") + s * 1_000).toISOString();
  test("a matched suite wait is cut only from the gate that owns it", () => {
    const b = wallBudget([
      { ts: t(0), event: "run-start", data: {} },
      { ts: t(0), event: "phase-start", taskId: "T1", data: { phase: "judge", gate: "acceptance" } },
      { ts: t(0), event: "phase-start", taskId: "T1", data: { phase: "gate:test", gate: "test" } },
      { ts: t(0), event: "suite-wait", taskId: "T1", data: { count: 1 } },
      { ts: t(4), event: "suite-admitted", taskId: "T1", data: {} },
      { ts: t(10), event: "gate-result", taskId: "T1", data: { gate: "acceptance", pass: true, durationMs: 10_000 } },
      { ts: t(10), event: "gate-result", taskId: "T1", data: { gate: "test", pass: true, durationMs: 10_000 } },
      { ts: t(10), event: "run-end", data: {} },
    ])!;
    expect(b.taskMs.acceptance).toBe(10_000); // the judge kept running through the sibling's wait
    expect(b.taskMs.test).toBe(6_000);
    expect(b.taskMs.queue).toBe(4_000);

    // A wait the daemon attributes to another gate is cut from THAT gate: acceptance owning a wait
    // reads acceptance 6s and queue 4s, and the sibling test span keeps its full ten.
    const owned = wallBudget([
      { ts: t(0), event: "run-start", data: {} },
      { ts: t(0), event: "phase-start", taskId: "T1", data: { phase: "judge", gate: "acceptance" } },
      { ts: t(0), event: "phase-start", taskId: "T1", data: { phase: "gate:test", gate: "test" } },
      { ts: t(0), event: "suite-wait", taskId: "T1", data: { count: 1, gate: "acceptance" } },
      { ts: t(4), event: "phase-start", taskId: "T1", data: { phase: "judge", gate: "acceptance", admitted: true } },
      { ts: t(10), event: "gate-result", taskId: "T1", data: { gate: "acceptance", pass: true, durationMs: 10_000 } },
      { ts: t(10), event: "gate-result", taskId: "T1", data: { gate: "test", pass: true, durationMs: 10_000 } },
      { ts: t(10), event: "run-end", data: {} },
    ])!;
    expect(owned.taskMs.acceptance).toBe(6_000);
    expect(owned.taskMs.queue).toBe(4_000);
    expect(owned.taskMs.test).toBe(10_000);

  });

  test("test: the wall budget's cost on four thousand rows stays under three times its cost on two thousand above a one hundred millisecond noise floor, while a deliberately quadratic stand-in measured the same way fails it (T-F4)", () => {
    // ANL-022 §3 T1 #5 (REL, T-F4): the former 2 s ceiling tested machine speed. Linearity is a
    // same-run relative measurement; the arithmetic witness on both sizes stays. T = default 20 s.
    const waits = (pairs: number): JournalEvent[] => {
      const many: JournalEvent[] = [{ ts: t(0), event: "run-start", data: {} }];
      for (let i = 0; i < pairs; i++) {
        many.push({ ts: t(2 * i), event: "suite-wait", taskId: "T1", data: { count: 1 } });
        many.push({ ts: t(2 * i + 1), event: "suite-admitted", taskId: "T1", data: {} });
      }
      many.push({ ts: t(2 * pairs), event: "gate-result", taskId: "T1", data: { gate: "test", pass: true, durationMs: 2 * pairs * 1_000 } });
      many.push({ ts: t(2 * pairs), event: "run-end", data: {} });
      return many;
    };
    const twoThousand = waits(1_000);
    const fourThousand = waits(2_000);
    expect(wallBudget(twoThousand)!.taskMs).toMatchObject({ queue: 1_000_000, test: 1_000_000 });
    expect(wallBudget(fourThousand)!.taskMs).toMatchObject({ queue: 2_000_000, test: 2_000_000 });

    let observed: unknown;
    const costRatio = (work: (rows: JournalEvent[]) => unknown) => {
      const measure = (rows: JournalEvent[], repeats: number) => {
        const start = performance.now();
        for (let i = 0; i < repeats; i++) observed = work(rows);
        return performance.now() - start;
      };
      // Warm both sizes. Every sample re-validates the 100 ms noise floor on its own smaller
      // measurement: a scheduling pause that inflates one calibration batch cannot leave later
      // samples sub-millisecond, and the denominator is never clamped — a sample below the
      // floor doubles the identical batch count and remeasures BOTH sizes.
      measure(twoThousand, 1); measure(fourThousand, 1);
      let repeats = 1;
      const sample = (i: number): number => {
        // Alternate order so neither size systematically meets the host's load first.
        const times = i % 2 ? [measure(fourThousand, repeats), measure(twoThousand, repeats)].reverse()
          : [measure(twoThousand, repeats), measure(fourThousand, repeats)];
        if (times[0]! < 100) { repeats *= 2; return sample(i); }
        return times[1]! / times[0]!;
      };
      const ratios = Array.from({ length: 3 }, (_, i) => sample(i));
      return ratios.sort((a, b) => a - b)[1]!;
    };
    const linear = (ratio: number) => expect(ratio).toBeLessThan(3);
    linear(costRatio(wallBudget));
    // Every row is compared with every other: doubling the rows quadruples the work.
    const quadratic = (rows: JournalEvent[]) => {
      let sum = 0;
      for (let i = 0; i < rows.length; i += 4)
        for (let j = 0; j < rows.length; j += 4) sum = (sum + rows[i]!.ts.length * rows[j]!.ts.length) | 0;
      return sum;
    };
    const badRatio = costRatio(quadratic);
    expect(badRatio).toBeGreaterThanOrEqual(3);
    expect(() => linear(badRatio)).toThrow();
    expect(Number.isFinite(observed)).toBe(true); // consume the measured stand-in's result
  });
});

// CG1 (v2.6.4): one waived test gate leaves one owed check. Every consumer surface reads the CURRENT
// fold, so a discharge appended after the run-end row moves all five — while the run-end row itself
// stays historical — and a legacy waive with no obligation reads unknown, never zero.
describe("CG1 current owed-check fold on every consumer surface", () => {
  const t = (s: number) => new Date(Date.parse("2026-09-29T00:00:00.000Z") + s * 1_000).toISOString();
  const graph = validateGraph({
    version: 1,
    spec: { source: "prd", paths: ["cg1"], hash: "cg1" },
    tasks: [{ id: "T1", title: "task T1", goal: "task T1", shape: "implement", complexity: 3, acceptance: ["a"], status: "done" }],
  });
  const base = "b".repeat(40);
  const head = "c".repeat(40);
  const obligation = {
    version: 1, id: "owed-t1-test", runId: "run-cg1", taskId: "T1", gate: "test", base, head, subject: "subject-1",
    patch: "patch-1", patches: ["patch-1"], criteria: "criteria-1", files: ["src/a.ts"], authors: ["fake:fake-1"],
    declared: [{ key: "fake:fake-1", vendor: "fakeco" }], cause: "operator waive", evidence: "tickmarkr verify --record run-cg1",
    disposition: "accepted-risk", known: true,
  };
  const seed = (runId: string, waive: Record<string, unknown>) => {
    const repo = makeRepo({ "keep.txt": "x\n" });
    saveGraph(repo, graph);
    const j = Journal.create(repo, runId);
    const rows: JournalEvent[] = [
      { ts: t(0), event: "run-start", data: { baseRef: "base", graphDefinitionHash: graphDefinitionHash(graph) } },
      { ts: t(1), event: "task-dispatch", taskId: "T1", data: { assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "cheap" }, attempt: 0, workerDispatchOrdinal: 0 } },
      { ts: t(10), event: "gate-result", taskId: "T1", data: { gate: "test", pass: false, details: "1 failed" } },
      { ts: t(11), event: "task-human", taskId: "T1", data: { kind: "gate-fail" } },
      { ts: t(20), event: "task-approved", taskId: "T1", data: { by: "operator", release: "gate-satisfied", gate: "test", park: { line: 4, ts: t(11) }, ...waive } },
      { ts: t(21), event: "run-resume", data: { pid: 1 } },
      { ts: t(22), event: "task-done", taskId: "T1", data: {} },
      { ts: t(23), event: "merge", taskId: "T1", data: { branch: `tickmarkr/${runId}`, commit: "d".repeat(40) } },
      { ts: t(24), event: "run-end", data: { done: ["T1"], failed: [], human: [], blocked: [], pending: [], tipVerify: "passed" } },
    ];
    writeFileSync(join(j.dir, "journal.jsonl"), rows.map((e) => JSON.stringify(e)).join("\n") + "\n");
    return { repo, j };
  };
  /** One bounded frame drawn on a colour terminal — the frame `status --watch --plain` paints there. */
  const terminal = async (repo: string, runId: string): Promise<string> => {
    const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const noColor = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      return (await status(["--watch", "--plain", runId], repo, { iterations: 1, sleep: async () => {} })).replace(/\x1b\[[0-9;]*m/gu, "");
    } finally {
      write.mockRestore();
      if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
      if (noColor !== undefined) process.env.NO_COLOR = noColor;
    }
  };
  const surfaces = async (repo: string, runId: string) => ({
    "status plain": await status([runId], repo),
    "status oneline": await status([runId, "--oneline"], repo),
    "status watch": await status(["--watch", runId], repo, { iterations: 1, sleep: async () => {} }),
    // The same watch surface on a terminal: its frames lead with the current fold too.
    "status watch terminal": await terminal(repo, runId),
    "report text": await report([runId], repo),
    "report markdown": await report([runId, "--md"], repo),
  });

  test("status plain oneline watch and report text markdown render the current fold after run-end; validated discharge changes outstanding 1 to 0 on all five surfaces whereas legacy evidence reads unknown", async () => {
    const { repo, j } = seed("run-cg1", { obligation });
    const before = await surfaces(repo, "run-cg1");
    expect(Object.keys(before)).toHaveLength(6);
    for (const [surface, out] of Object.entries(before)) {
      expect(out, surface).toContain("outstanding 1");
      expect(out, surface).not.toContain("outstanding 0");
    }
    expect(before["status plain"].split("\n")[2]).toBe("needs you: outstanding 1 (T1 test) · 0 parked · 0 failed");
    // The terminal frame (its task board, not the plain print) opens with the same three lead lines, above its brand lockup.
    expect(before["status watch terminal"]).toMatch(/▌ TASKS/u);
    expect(before["status watch terminal"].split("\n").slice(0, 3)).toEqual(before["status plain"].split("\n").slice(0, 3));
    expect(before["status oneline"]).toContain("end-to-end first pass 0/1 · ");
    expect(before["status oneline"]).toContain(" wall · needs you: outstanding 1 (T1 test) · 0 parked · 0 failed");

    // verify --record's proof, appended after run-end: the hash-bound artifact measured the exact range green.
    const artifactPath = join(j.dir, "verify-results.json");
    const artifact = Buffer.from(JSON.stringify({ base, head, mergeBase: base, green: true, files: ["src/a.ts"], criteria: "criteria-1", gateRows: [{ gate: "test", pass: true }] }));
    writeFileSync(artifactPath, artifact);
    const runEnd = readFileSync(join(j.dir, "journal.jsonl"), "utf8");
    appendFileSync(join(j.dir, "journal.jsonl"), JSON.stringify({ ts: t(30), event: "owed-check-discharged", taskId: "T1", data: {
      ids: ["owed-t1-test"], gates: ["test"], mapping: "exact", mergeBase: base, head, criteria: "criteria-1",
      artifactPath, artifactSha256: createHash("sha256").update(artifact).digest("hex"), authorChannels: [],
    } }) + "\n");
    const after = await surfaces(repo, "run-cg1");
    for (const [surface, out] of Object.entries(after)) {
      expect(out, surface).toContain("outstanding 0");
      expect(out, surface).not.toContain("outstanding 1");
    }
    // The run-end row is history: nothing above re-read or rewrote it.
    expect(readFileSync(join(j.dir, "journal.jsonl"), "utf8").startsWith(runEnd)).toBe(true);

    // A legacy waive — no obligation on the row — is debt nobody can count: unknown, never zero.
    const legacy = seed("run-cg1-legacy", {});
    for (const [surface, out] of Object.entries(await surfaces(legacy.repo, "run-cg1-legacy"))) {
      expect(out, surface).toContain("outstanding unknown");
      expect(out, surface).not.toMatch(/outstanding \d/u);
    }
  });
});

// D-1756: a fatal record's error is data. The text report and the markdown record print every C0, DEL
// and C1 control in it as a visible escape, so a reviewer's 7-bit or 8-bit OSC/CSI/ST payload never
// reaches the terminal and the reader still sees it was there; a plain error prints unchanged.
describe("a fatal error's terminal controls print as visible escapes in the report", () => {
  test.each([
    ["plain", "merge lock lost", "merge lock lost"],
    ["7-bit OSC/CSI", "\x1b]0;GREEN\x07\x1b[2J\x1b[Hlock lost", "\\x1b]0;GREEN\\x07\\x1b[2J\\x1b[Hlock lost"],
    ["8-bit OSC/ST/CSI", "\x9d0;GREEN\x9c\x9b2J\x9bHlock lost", "\\u009d0;GREEN\\u009c\\u009b2J\\u009bHlock lost"],
    ["carriage return and DEL", "lock\r\x7flost\tnow", "lock\\x0d\\x7flost now"],
  ])("%s: the text report and the markdown record of a production fatal record name the crash with its controls escaped", async (_, raw, shown) => {
    const repo = makeRepo({ "keep.txt": "x\n" });
    const j = Journal.create(repo, "run-fatal");
    j.append("run-start", undefined, { runId: "run-fatal" });
    recordFatalRunEnd(j, "run-fatal", "b", new Error(raw), undefined, "merge");
    expect(j.read().at(-1)!.data.error).toBe(raw); // the journal keeps the raw bytes
    for (const out of [await report(["run-fatal"], repo), await report(["run-fatal", "--md"], repo)]) {
      expect(out).toContain(`run crashed — merge failed: ${shown}`);
      expect(out).toContain(`unknown: fatal run-end — merge failed: ${shown}`);
      expect(out).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u);
    }
  });
});
