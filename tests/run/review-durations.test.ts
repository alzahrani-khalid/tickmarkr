import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { acquireApprovalSerialization } from "../../src/run/lock.js";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { shq, type BillingChannel } from "../../src/adapters/types.js";
import { runDaemon } from "../../src/run/daemon.js";
import { Journal, readReviewDurationHistory, readReviewNoVerdictHistory } from "../../src/run/journal.js";
import { authedModels, COMMIT, makeRepo, setupRepo, T } from "../helpers/tmprepo.js";

// Row 491 (b): review seat time is read from the run journals — no second state file.
const SEAT = "codex:gpt-5.6";
const row = (event: string, data: Record<string, unknown>, ts = "2026-11-17T10:00:00.000Z") =>
  ({ ts, event, taskId: "T1", data });
const writeRun = (repo: string, runId: string, rows: object[], ended = true) => {
  const journal = Journal.create(repo, runId);
  const all = [{ ts: "2026-11-17T09:00:00.000Z", event: "run-start", data: {} }, ...rows,
    ...(ended ? [{ ts: "2026-11-17T23:00:00.000Z", event: "run-end", data: {} }] : [])];
  writeFileSync(join(journal.dir, "journal.jsonl"), all.map((r) => JSON.stringify(r)).join("\n") + "\n");
};
const delivered = (ms: number, ts?: string, extra: Record<string, unknown> = {}) =>
  row("gate-result", { gate: "review", pass: true, reviewer: SEAT, seatDurationMs: ms, ...extra }, ts);
const runId = (n: number) => `run-20261117-000000-${String(n).padStart(16, "0")}`;

describe("row 491 (b) review duration history", () => {
  test("the review duration history keeps the newest twenty samples per seat across the run window and gives median, count and newest date", () => {
    const repo = makeRepo({ "keep.txt": "x" });
    // eleven completed runs: the oldest is outside the ten-run window, so its 999999 ms never counts
    writeRun(repo, runId(0), [delivered(999_999)]);
    for (let n = 1; n <= 10; n++) {
      writeRun(repo, runId(n), [1, 2, 3].map((i) => delivered(n * 1000 + i, `2026-11-${String(n + 5).padStart(2, "0")}T10:00:0${i}.000Z`)));
    }
    // a run that has not ended is read only when the caller names it as its current run
    writeRun(repo, runId(11), [row("gate-result", { gate: "review", pass: false, reviewer: "omp:gemini", seatDurationMs: 1_344_000 }, "2026-11-18T01:00:00.000Z")], false);
    const history = readReviewDurationHistory(repo);
    expect(history.runs).toHaveLength(10);
    expect(history.unreadable).toEqual([]);
    // thirty samples in the window; the newest twenty are runs 4..10 minus run 4's first: 4002..10003
    const kept = [4002, 4003, ...[5, 6, 7, 8, 9, 10].flatMap((n) => [1, 2, 3].map((i) => n * 1000 + i))];
    expect(kept).toHaveLength(20);
    expect(history.channels.get(SEAT)).toEqual({ medianMs: (kept[9]! + kept[10]!) / 2, count: 20, newest: "2026-11-15T10:00:03.000Z" });
    expect(history.channels.has("omp:gemini")).toBe(false);
    const current = readReviewDurationHistory(repo, { runId: runId(11) });
    expect(current.channels.get("omp:gemini")).toEqual({ medianMs: 1_344_000, count: 1, newest: "2026-11-18T01:00:00.000Z" });
    // the named run takes a window slot: run 1 drops out, so the seat's median is unchanged (newest twenty)
    expect(current.runs).toHaveLength(10);
    expect(current.channels.get(SEAT)?.count).toBe(20);
    // a resumed older-id run named as current takes a slot ahead of ten newer completed runs, and its fresh
    // sample outranks the twenty older-dated ones by the row's own date
    const resumed = "run-20261101-000000-0000000000000099"; // sorts below every other run id
    writeRun(repo, resumed, [delivered(999_999), delivered(77_000, "2026-11-24T10:00:00.000Z")], false);
    const named = readReviewDurationHistory(repo, { runId: resumed });
    expect(named.runs).toContain(resumed);
    expect(named.runs).toHaveLength(10);
    expect(named.channels.get(SEAT)).toMatchObject({ count: 20, newest: "2026-11-24T10:00:00.000Z" });
    // an even count near Number.MAX_VALUE: the mean of the middle two stays finite
    const big = makeRepo({ "keep.txt": "x" });
    writeRun(big, runId(1), [delivered(Number.MAX_VALUE), delivered(Number.MAX_VALUE)]);
    expect(readReviewDurationHistory(big).channels.get(SEAT)?.medianMs).toBe(Number.MAX_VALUE);
    // an odd count takes the middle sample
    const odd = makeRepo({ "keep.txt": "x" });
    writeRun(odd, runId(1), [delivered(5000), delivered(1000), delivered(9000)]);
    expect(readReviewDurationHistory(odd).channels.get(SEAT)).toMatchObject({ medianMs: 5000, count: 3 });
  });

  test("the closed sample table counts a delivered verdict and a timeout and no other cause or row", () => {
    const repo = makeRepo({ "keep.txt": "x" });
    const note = (cause: string, ms: unknown = 7000) => row("review-no-verdict", { reviewer: SEAT, noVerdict: true, cause, seatDurationMs: ms });
    const gateNoVerdict = (cause: string) => row("gate-result", { gate: "review", reviewer: SEAT, noVerdict: true, infra: true, skipped: true, cause, seatDurationMs: 7000 });
    writeRun(repo, runId(1), [
      delivered(1000), // a pass
      // a parsed fail, even one the daemon's generic classifier stamped infra from its finding text
      row("gate-result", { gate: "review", pass: false, reviewer: SEAT, seatDurationMs: 3000, infra: true, classification: "infra", findings: ["infrastructure blocked execution"] }),
      note("timeout", 5000), // a timeout note
      ...["silent", "launch-never-started", "seat-launch-failed", "transport", "no-verdict", "closure-mismatch"].flatMap((cause) => [note(cause), gateNoVerdict(cause)]),
      note("malformed-verdict"),
      row("gate-result", { gate: "review", pass: false, reviewer: SEAT, unparseable: true, cause: "malformed-verdict", seatDurationMs: 7000 }),
      row("gate-result", { gate: "review", pass: true, seatDurationMs: 7000 }), // seatless
      row("gate-result", { gate: "review", skipped: true, verdict: "skipped", policy: "risk", reason: "low risk", reviewer: SEAT, seatDurationMs: 7000 }),
      delivered(7000, undefined, { reused: true }),
      delivered(7000, undefined, { replayedFromAttempt: 0, attempt: 1 }), // a verdict replayed from the prior attempt
      row("gate-result", { gate: "review", pass: true, reviewer: "", seatDurationMs: 7000 }), // blank reviewer: seatless
      row("review-no-verdict", { reviewer: SEAT, cause: "timeout", skipped: true, seatDurationMs: 7000 }),
      row("review-no-verdict", { reviewer: SEAT, cause: "timeout", verdict: "skipped", seatDurationMs: 7000 }),
      delivered(-1), delivered(Number.NaN), row("gate-result", { gate: "review", pass: true, reviewer: SEAT }), note("timeout", -5), note("timeout", "7000"),
      row("gate-result", { gate: "acceptance", pass: true, reviewer: SEAT, seatDurationMs: 7000 }),
    ]);
    // pass 1000, parsed fail 3000, timeout 5000: nothing else reaches the median
    const history = readReviewDurationHistory(repo);
    expect(history.channels.get(SEAT)).toEqual({ medianMs: 3000, count: 3, newest: "2026-11-17T10:00:00.000Z" });
    expect([...history.channels.keys()]).toEqual([SEAT]);
  });

  test("a review no verdict note carries the seat run time and the gate row that repeats it is counted once", async () => {
    // a real daemon round: the only review seat overruns review.timeoutMs, so run-gates notes the timeout
    // and the daemon journals the terminal review gate row repeating it
    const { repo, scriptPath } = setupRepo([T("T1", { acceptance: [{ oracle: "command", command: "true" }] })],
      { tasks: { T1: [{ shell: `echo work > T1.txt && ${COMMIT} work`, result: { ok: true, summary: "work" } }] } },
      "concurrency: 1\nreview: { required: true, prefer: [seat-b], timeoutMs: 1000 }\n");
    const config = join(repo, ".tickmarkr", "config.yaml");
    writeFileSync(config, readFileSync(config, "utf8").replace("judge: { adapter: fake, model: fake-1 }", "judge: { adapter: fake, model: fake-2 }"));
    class Author extends FakeAdapter {
      override channels(): BillingChannel[] { return [super.channels()[0]!, { ...super.channels()[1]!, tier: "cheap" }]; }
    }
    class Seat extends FakeAdapter {
      override id = "seat-b";
      override vendor = "seat-b";
      override async probe() { return { installed: true, authed: true, version: "fake", models: ["seat-b"], modelAuth: authedModels(["seat-b"]) }; }
      override channels(): BillingChannel[] { return [{ adapter: "seat-b", model: "seat-b", vendor: "seat-b", channel: "api", tier: "frontier" }]; }
      override headlessCommand(): string { return `printf %s ${shq("Inspecting implementation")}; sleep 2`; }
    }
    const id = "run-review-duration";
    await runDaemon(repo, { adapters: [new Author(scriptPath), new Seat(scriptPath)], runId: id });
    const rows = Journal.open(repo, id).read();
    const noted = rows.filter((r) => r.event === "review-no-verdict");
    expect(noted).toHaveLength(1);
    expect(noted[0]!.data).toMatchObject({ reviewer: "seat-b:seat-b", cause: "timeout" });
    const ms = noted[0]!.data.seatDurationMs as number;
    expect(ms).toBeGreaterThan(0);
    const gate = rows.filter((r) => r.event === "gate-result" && r.data.gate === "review");
    expect(gate.map((r) => r.data.seatDurationMs)).toEqual([ms]);
    expect(readReviewDurationHistory(repo, { runId: id }).channels.get("seat-b:seat-b")).toEqual({ medianMs: ms, count: 1, newest: noted[0]!.ts });
  }, 60_000);

  test("one unparseable row voids a journal, which holds its slot and counts unreadable", () => {
    const repo = makeRepo({ "keep.txt": "x" });
    writeRun(repo, runId(1), [delivered(1000)]);
    writeRun(repo, runId(2), [delivered(2000)]);
    const bad = Journal.create(repo, runId(3));
    mkdirSync(bad.dir, { recursive: true });
    writeFileSync(join(bad.dir, "journal.jsonl"), `${JSON.stringify(delivered(9000))}\n{not json\n`);
    const history = readReviewDurationHistory(repo, { window: 2 });
    expect(history.unreadable).toEqual([runId(3)]);
    expect(history.runs).toEqual([runId(2)]);
    expect(history.channels.get(SEAT)).toMatchObject({ medianMs: 2000, count: 1 });
    // a sample whose date is missing or not a date voids its journal the same way
    for (const ts of [undefined, null, 5, "yesterday"]) {
      const dated = makeRepo({ "keep.txt": "x" });
      writeRun(dated, runId(1), [delivered(1000)]);
      writeRun(dated, runId(2), [{ ...delivered(2000), ts }]);
      const read = readReviewDurationHistory(dated);
      expect(read.unreadable).toEqual([runId(2)]);
      expect(read.channels.get(SEAT)).toMatchObject({ medianMs: 1000, count: 1, newest: "2026-11-17T10:00:00.000Z" });
    }
  });
});

const publicationCut = vi.hoisted(() => ({
  next: undefined as { path: string; keep: (bytes: Buffer) => number } | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const appendFileSync: typeof fs.appendFileSync = (path, body, options) => {
    const cut = publicationCut.next;
    if (!cut || path !== cut.path || !fs.existsSync(`${path}.append.stage`)) {
      return fs.appendFileSync(path, body, options);
    }
    publicationCut.next = undefined;
    const bytes = Buffer.from(body);
    fs.appendFileSync(path, bytes.subarray(0, cut.keep(bytes)), options);
    throw new Error("publication cut");
  };
  return { ...fs, appendFileSync, default: { ...fs, appendFileSync } };
});

test("test: strict reviewer histories retain duration samples and no-verdict counts after a recognized publication cut and reserve the unreadable window slot for unknown bytes", async () => {
  const repo = makeRepo({ "keep.txt": "x" });
  const newest = "2026-11-17T10:00:03.000Z";
  writeRun(repo, runId(0), [delivered(200_000)]);
  writeRun(repo, runId(1), [delivered(1234, newest), row("review-no-verdict", { reviewer: SEAT, cause: "timeout" }),
    row("task-human", { kind: "human-gate" })]);
  writeRun(repo, runId(2), [delivered(400_000)]);
  const unknown = Journal.open(repo, runId(2));
  appendFileSync(join(unknown.dir, "journal.jsonl"), '{"unmatched"');
  const journal = Journal.open(repo, runId(1));
  publicationCut.next = { path: join(journal.dir, "journal.jsonl"), keep: () => 20 };
  expect(() => journal.append("task-approved", "T1", {
    by: "op", via: "cli", park: journal.newestBinding("T1"),
  })).toThrow("publication cut");
  const durations = readReviewDurationHistory(repo, { window: 2 });
  const counts = readReviewNoVerdictHistory(repo, 2);
  expect(durations.runs).toEqual([runId(1)]);
  expect(durations.unreadable).toEqual([runId(2)]);
  expect(durations.channels.get(SEAT)).toEqual({ medianMs: 1234, count: 1, newest });
  expect(counts.runs).toEqual([runId(1)]);
  expect(counts.unreadable).toEqual([runId(2)]);
  expect(counts.counts.get(SEAT)).toBe(1);
  const serialization = await acquireApprovalSerialization(repo, journal.runId);
  try { journal.recoverPublications(); } finally { serialization.release(); }
  expect(readReviewDurationHistory(repo, { window: 2 })).toEqual(durations);
  expect(readReviewNoVerdictHistory(repo, 2)).toEqual(counts);
});
