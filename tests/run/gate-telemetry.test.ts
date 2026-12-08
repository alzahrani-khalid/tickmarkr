// v2.0 T2 (OBS-554): run-1734's 32 test-gate runs averaged 15.6 minutes beside a second tickmarkr run
// on the same box, and the journal could not decompose suite growth from load contention — no row
// recorded machine load, and one logical `test` row covered a selected screen plus a full suite with
// other gates in between. These fixtures pin the measurement that makes the decomposition possible:
// every gate-result row carries the gate's OWN duration and the load it started and finished under,
// the composite test row splits its two suites, and the verdict gates keep one span per dispatch.
// Measurement only — no scheduler is exercised here, because none was built.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import type { AuthHealth, BillingChannel } from "../../src/adapters/types.js";
import { captureBaseline } from "../../src/gates/baseline.js";
import { resetLoadProviderForTests, setLoadProviderForTests } from "../../src/gates/run-gates.js";
import { graphDefinitionHash, loadGraph } from "../../src/graph/graph.js";
import { gitHead, sh } from "../../src/run/git.js";
import { GATE_NAMES } from "../../src/graph/schema.js";
import { runDaemon as daemon } from "../../src/run/daemon.js";
import { Journal } from "../../src/run/journal.js";
import { authedModels, COMMIT, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

// The five fields every gate-result row must carry — durationMs, load1Start, load1End, load1Max and
// load1Mean. A row is telemetered only when ALL are present as numbers. Absence is the falsifier — a
// row that dropped one is not "mostly measured", it is unusable for a stratified recalibration.
const TELEMETRY_FIELDS = ["durationMs", "load1Start", "load1End", "load1Max", "load1Mean"] as const;
const carriesTelemetry = (data: Record<string, unknown>): boolean =>
  TELEMETRY_FIELDS.every((f) => typeof data[f] === "number");

// THE rows under test: the daemon's own `gate-result` journal events, written through the one
// journalGateResult helper that serves both onGate sites. Read straight off the ledger — a
// measurement kept anywhere else is not the row the spec requires.
type GateRow = Record<string, unknown> & {
  gate: string; pass?: boolean; durationMs: number;
  load1Start: number; load1End: number; load1Max: number; load1Mean: number;
};
const gateRows = (repo: string, runId: string): GateRow[] =>
  Journal.open(repo, runId).read().filter((e) => e.event === "gate-result").map((e) => e.data as GateRow);

// setupRepo's fixture plus the extra seats a case needs; the scripted fake is always in the fleet.
const runDaemon = async (fixture: { repo: string; fake: FakeAdapter }, runId: string, extra: FakeAdapter[] = []) => {
  await daemon(fixture.repo, { adapters: [fixture.fake, ...extra], runId });
};

/** v2.6.7 T1: a selected run is now only an attributed behavioral test-red repair's admitted diagnostic. The run
 * resumes over a journaled full-provenance red naming `failing` and a baseline whose harness timing admits it. */
const attributedRepair = async (fixture: { repo: string; fake: FakeAdapter }, runId: string, test: string, failing: string) => {
  const commands = { test };
  const journal = Journal.create(fixture.repo, runId);
  journal.append("run-start", undefined, { baseRef: await gitHead(fixture.repo), commands, graphDefinitionHash: graphDefinitionHash(loadGraph(fixture.repo)) });
  journal.append("gate-result", "T1", { gate: "test", pass: false, details: `FAIL ${failing} > known defect`, disposition: "behavioral",
    commit: "a".repeat(40), failingFiles: [failing], selectionDecision: { scope: "full" } });
  const baseline = await captureBaseline(fixture.repo, commands);
  // synthetic timing claims no capacity (absent stays comparable wherever the daemon divides the machine)
  baseline.commands.test = { ...baseline.commands.test!, capacity: undefined, fileDurations: [{ file: failing, durationMs: 500 }, { file: "heavy.test.js", durationMs: 9_500 }] };
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify(baseline));
  await daemon(fixture.repo, { adapters: [fixture.fake], runId, resume: true });
};

const oneTask = (id: string, extra = "") => ({
  tasks: { [id]: [{ shell: `echo ${id} > ${id.toLowerCase()}.txt${extra} && ${COMMIT} ${id.toLowerCase()}`, result: { ok: true, summary: "done" } }] },
});

afterEach(() => resetLoadProviderForTests());

describe("gate-result telemetry (v2.0 T2, fake adapter, zero tokens)", () => {
  test("test: every gate-result row for all seven gates carries durationMs load1Start and load1End and a row missing any field fails the closed-set assertion", async () => {
    // A green run journals one row per declared gate. build/test/lint have no command in this repo,
    // so they are journaled as skips — the quantifier is "every row", not "every row that ran a
    // command", and a skip that reports no duration is still a hole in the distribution.
    const fixture = setupRepo([T("T1")], oneTask("T1"));
    await runDaemon(fixture, "run-telemetry-closed-set");
    const rows = gateRows(fixture.repo, "run-telemetry-closed-set");
    // all seven gates, pass and fail alike, through the one journalGateResult helper
    expect([...new Set(rows.map((r) => r.gate))].sort()).toEqual([...GATE_NAMES].sort());
    // the quantifier is closed over the LEDGER itself: EVERY gate-result row, not a filtered subset,
    // so a gate whose verdict was journaled without a measurement is a hole, not an exemption.
    for (const row of rows) {
      expect({ gate: row.gate, telemetered: carriesTelemetry(row) }).toEqual({ gate: row.gate, telemetered: true });
      expect(row.durationMs).toBeGreaterThanOrEqual(0);
    }

    // the assertion has teeth: drop ONE field from a real row and the same predicate refuses it.
    for (const field of TELEMETRY_FIELDS) {
      const { [field]: _dropped, ...stripped } = rows[0]!;
      expect({ field, telemetered: carriesTelemetry(stripped) }).toEqual({ field, telemetered: false });
    }
  }, 120000);

  test("test: a gate started under one injected load value and finished under another journals both distinct samples so one shared sample fails", async () => {
    // Every read returns a NEW value, so a gate that sampled once and reused the number for both ends
    // would journal load1Start === load1End. The 1000 offset puts every sample far outside anything
    // os.loadavg could report on this machine: a row reading production load instead of the injected
    // provider is visible, not merely equal-by-accident.
    let reads = 0;
    setLoadProviderForTests(() => 1000 + ++reads);
    const fixture = setupRepo([T("T1")], oneTask("T1"));
    await runDaemon(fixture, "run-telemetry-two-samples");
    const rows = gateRows(fixture.repo, "run-telemetry-two-samples");

    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const { gate, load1Start: start, load1End: end } = row;
      // both samples came from the injected provider ...
      expect({ gate, injected: start > 1000 && end > 1000 }).toEqual({ gate, injected: true });
      // ... and they are two distinct reads, the start one before the gate ran and the end one after
      expect({ gate, distinct: start !== end }).toEqual({ gate, distinct: true });
      expect(end).toBeGreaterThan(start); // the provider only ever moves forward, so end is the later read
    }
    expect(reads).toBeGreaterThanOrEqual(2 * rows.length);
  }, 120000);

  test("test: a gate whose injected load provider reports an interior peak higher than both endpoints records load1Max at that peak and load1Mean over every sample beside load1Start and load1End whereas telemetry that reports the endpoints alone fails", async () => {
    const marker = join(makeTestTempDir("tickmarkr-load-sample-"), "finished");
    let reads = 0;
    setLoadProviderForTests(() => {
      reads += 1;
      if (reads <= 6) return 0; // round-entry + evidence/scope screens precede the build
      if (reads === 7) return 1;
      return existsSync(marker) ? 2 : 9;
    });
    const fixture = setupRepo(
      [T("T1")], oneTask("T1"),
      `gates:\n  build: "if [ ! -f t1.txt ]; then true; else sleep 3.1; touch '${marker}'; fi"\n`,
    );
    await runDaemon(fixture, "run-telemetry-interior-peak");
    const row = gateRows(fixture.repo, "run-telemetry-interior-peak").find((gate) => gate.gate === "build")!;

    expect(row.load1Start).toBe(1);
    expect(row.load1End).toBe(2);
    expect(row.load1Max).toBe(9);
    expect(row.load1Mean).toBeGreaterThan((row.load1Start + row.load1End) / 2);
    expect(row.load1Mean).toBeLessThan(row.load1Max);
    const endpointsOnly = { load1Start: row.load1Start, load1End: row.load1End };
    expect(carriesTelemetry(endpointsOnly)).toBe(false);
  }, 120000);

  test("test: a gate whose shell result carries reapedGroup true journals reapedGroup on its row and a result without it journals no such field whereas a row that drops the flag fails", async () => {
    const fixture = setupRepo(
      [T("T1")], oneTask("T1"),
      'gates:\n  build: "if [ ! -f t1.txt ]; then true; else sleep 30 & fi"\n  lint: "true"\n',
    );
    await runDaemon(fixture, "run-telemetry-reaped-group");
    const rows = gateRows(fixture.repo, "run-telemetry-reaped-group");
    expect(rows.find((row) => row.gate === "build")?.reapedGroup).toBe(true);
    expect(Object.hasOwn(rows.find((row) => row.gate === "lint")!, "reapedGroup")).toBe(false);
  }, 120000);

  // ANL-022 §3 T1 #4/#10 (ALT, T-F2): scale both long alternatives x10, T = 180 s.
  // Keep the selected delay and all lower bounds; half the full run separates selection,
  // and half the intervening gate separates the sum from a span that includes that wait.
  const SELECTED_MS = 500;
  const INTERVENING_MS = 1200 * 10;
  const FULL_MS = 1600 * 10;

  test("test: with the full suite and the intervening gate scaled ten times the screen stays below half the full run and the summed duration below the sum less half the intervening gate, while a screen command that runs the whole suite measures at least half the scaled full run (T-F2)", async () => {
    // `$#` is 0 for the merge-candidate full suite and 1 once run-gates appends the selected file,
    // so ONE configured command gives the screen and the suite different, known costs.
    const testCmd = `sh -c 'if [ $# -gt 0 ]; then sleep ${SELECTED_MS / 1000}; else sleep ${FULL_MS / 1000}; fi' tkr`;
    const fixture = setupRepo(
      [T("T1", { acceptance: [
        { oracle: "command", command: `sleep ${INTERVENING_MS / 1000}`, text: "delayed intervening gate" },
        "done",
      ] })],
      // the worker's only change is a TEST file, so coveringTests attributes the diff and the attributed
      // test-red repair runs its admitted diagnostic instead of falling back to the full suite
      { tasks: { T1: [{ shell: `echo "// worker" > covered.test.js && ${COMMIT} covered`, result: { ok: true, summary: "done" } }] } },
      `gates: { test: "${testCmd}" }\n`,
    );
    await attributedRepair(fixture, "run-telemetry-composite", testCmd, "covered.test.js");
    const { repo } = fixture;
    // (the seeded attributed red is the journal's prior evidence, not this round's measurement)
    const rows = gateRows(repo, "run-telemetry-composite").filter((r) => r.commit !== "a".repeat(40));
    const testRows = rows.filter((r) => r.gate === "test");
    const intervening = rows.find((r) => r.gate === "acceptance")!;
    const events = Journal.open(repo, "run-telemetry-composite").read();

    // OBS-1176: the screen the semantic gates acted on is its own row, published before them; the
    // merge-candidate round ran the whole suite on the same commit and journaled the second row
    expect(testRows).toHaveLength(2);
    const [screen, row] = testRows as [GateRow, GateRow];
    expect(screen.selectedTests).toEqual(["covered.test.js"]);
    expect(screen.fullSuite).toBeUndefined();
    expect(row.selectedTests).toEqual(["covered.test.js"]);
    expect(row.fullSuite).toBe(true);
    expect(intervening.durationMs).toBeGreaterThanOrEqual(INTERVENING_MS); // the intervening gate really was delayed

    const selected = screen.durationMs;
    const full = row.durationMs;
    // each row carries only its own interval, named by its phase, so neither re-counts the other
    expect(screen.selectedDurationMs).toBe(selected);
    expect(row.fullDurationMs).toBe(full);
    expect(Object.hasOwn(row, "selectedDurationMs")).toBe(false);
    const duration = selected + full;
    expect(selected).toBeGreaterThanOrEqual(SELECTED_MS);
    const screenIsSelected = (ms: number) => expect(ms).toBeLessThan(FULL_MS / 2);
    screenIsSelected(selected);
    expect(full).toBeGreaterThanOrEqual(FULL_MS);

    // full-only counting fails: the screen's cost is in there too
    expect(duration).toBeGreaterThanOrEqual(SELECTED_MS + FULL_MS);
    const excludesIntervening = (ms: number) => expect(ms).toBeLessThan(SELECTED_MS + FULL_MS + INTERVENING_MS / 2);
    excludesIntervening(duration);
    expect(() => excludesIntervening(duration + intervening.durationMs)).toThrow();

    // and it is measured where the gate runs, not re-derived: the journal span from the round's first
    // `test` phase-start to its verdict is strictly larger, because it contains everything in between
    const firstTestStart = events.find((e) => e.event === "phase-start" && e.data.gate === "test")!;
    const verdict = events.filter((e) => e.event === "gate-result" && e.data.gate === "test").at(-1)!;
    const journalSpan = Date.parse(verdict.ts) - Date.parse(firstTestStart.ts);
    expect(journalSpan).toBeGreaterThan(duration + INTERVENING_MS);

    // Test-local mutation: ignore the selected file argument and execute the fixture's whole suite.
    // This is the same timed shell seam used by the real gate, with no nested Vitest invocation.
    const wholeSuiteScreen = await sh(`sh -c 'sleep ${FULL_MS / 1000}' tkr covered.test.js`, repo);
    expect(wholeSuiteScreen.code).toBe(0);
    expect(wholeSuiteScreen.durationMs).toBeGreaterThanOrEqual(FULL_MS / 2);
    expect(() => screenIsSelected(wholeSuiteScreen.durationMs!)).toThrow();
  }, 180000);

  // OBS-1176/1070: acceptance and review are launched on the strength of a green selected screen, so
  // that screen is a verdict someone acted on and must be on the ledger before they start. The full
  // merge-candidate suite afterwards is a SECOND invocation: its row must neither replace the screen's
  // (hidden) nor carry the screen's receipts again (duplicated).
  test("the production daemon journals a selected test result before both semantic phase starts and later journals its full test result under a distinct invocation versus a selected red stopping semantics, so a hidden or duplicated selected verdict fails", async () => {
    // `$#` > 0 only for the selected screen (run-gates appends the covered file); the full suite has none.
    const firstRound = async (runId: string, selectedExit: 0 | 1) => {
      const testCmd = `sh -c 'if [ $# -gt 0 ]; then echo FAIL covered.test.js; exit ${selectedExit}; fi' tkr`;
      const fixture = setupRepo([T("T1")], { tasks: { T1: [
        { shell: `echo "// worker" > covered.test.js && ${COMMIT} covered`, result: { ok: true, summary: "done" } },
        { shell: `echo "// repair" >> covered.test.js && ${COMMIT} repair`, result: { ok: true, summary: "done" } },
      ] } }, `gates: { test: "${testCmd}" }\n`);
      await attributedRepair(fixture, runId, testCmd, "covered.test.js");
      const events = Journal.open(fixture.repo, runId).read().filter((e) => e.taskId === "T1");
      const isRound = (e: (typeof events)[number]) => e.event === "phase-start" && e.data.phase === "gates";
      const start = events.findIndex(isRound);
      const next = events.findIndex((e, i) => i > start && isRound(e));
      return events.slice(start + 1, next < 0 ? undefined : next);
    };
    const at = (round: Awaited<ReturnType<typeof firstRound>>, match: (e: (typeof round)[number]) => boolean) =>
      round.findIndex(match);
    const semanticStart = (phase: string) => (e: { event: string; data: Record<string, unknown> }) =>
      e.event === "phase-start" && e.data.phase === phase;
    const ids = (row: Record<string, unknown>) =>
      ((row.evidenceReceipts ?? []) as Array<{ invocationId: string }>).map((r) => r.invocationId);

    const green = await firstRound("run-selected-published", 0);
    const testRows = green.filter((e) => e.event === "gate-result" && e.data.gate === "test");
    expect(testRows).toHaveLength(2);
    const [screen, full] = testRows as [(typeof green)[number], (typeof green)[number]];
    expect(screen.data).toMatchObject({ pass: true, selectedTests: ["covered.test.js"] });
    expect(screen.data.fullSuite).toBeUndefined();
    expect(full.data).toMatchObject({ pass: true, fullSuite: true });
    // the screen precedes BOTH semantic starts; the full suite follows them
    const judgeStart = at(green, semanticStart("judge"));
    const reviewStart = at(green, semanticStart("review"));
    expect(judgeStart).toBeGreaterThan(-1);
    expect(reviewStart).toBeGreaterThan(-1);
    const screenAt = green.indexOf(screen);
    const fullAt = green.indexOf(full);
    expect(screenAt).toBeLessThan(Math.min(judgeStart, reviewStart));
    expect(fullAt).toBeGreaterThan(Math.max(judgeStart, reviewStart));
    // distinct invocations, each on exactly one row: the full row does not re-carry the screen's receipt
    const screenId = (screen.data.evidenceReceipt as { invocationId: string }).invocationId;
    const fullId = (full.data.evidenceReceipt as { invocationId: string }).invocationId;
    expect(screenId).toBeTruthy();
    expect(fullId).toBeTruthy();
    expect(fullId).not.toBe(screenId);
    expect(ids(screen.data)).toContain(screenId);
    expect(ids(full.data)).not.toContain(screenId);
    expect(green.filter((e) => e.event === "gate-result" && ids(e.data).includes(screenId))).toHaveLength(1);

    // a red screen IS the round's verdict: journaled once, and neither semantic gate starts after it
    const red = await firstRound("run-selected-red", 1);
    const redTests = red.filter((e) => e.event === "gate-result" && e.data.gate === "test");
    expect(redTests).toHaveLength(1);
    expect(redTests[0]!.data).toMatchObject({ pass: false, selectedTests: ["covered.test.js"] });
    expect(redTests[0]!.data.fullSuite).toBeUndefined();
    expect(at(red, semanticStart("judge"))).toBe(-1);
    expect(at(red, semanticStart("review"))).toBe(-1);
    expect(red.filter((e) => e.event === "gate-result" && (e.data.gate === "acceptance" || e.data.gate === "review"))).toHaveLength(0);
  }, 180000);

  test("test: review & acceptance rows carry per-invocation durations & channels covering primary & retry so a single blended span fails", async () => {
    // Both verdict gates re-ask exactly once when the first seat answers unparseably (GATE-09 for the
    // judge, OBS-193 for the review), so the gate's own durationMs is an ENVELOPE over two dispatches.
    // The parked ceiling and inactivity-window recalibrations are stated per INVOCATION, so a single
    // blended span cannot fund them — these rows have to name each dispatch and what it cost.

    // acceptance: each acceptanceGate call first pays a separately delayed deterministic command,
    // then dispatches adapters with two different known delays. The command is pre-dispatch work:
    // wrapper-level timing reports PREPROCESS + adapter, while dispatch-seam timing reports adapter.
    const judged = setupRepo([T("T1", { acceptance: [
      { oracle: "command", command: `sleep ${PREPROCESS_MS / 1000}`, text: "delayed deterministic setup" },
      "done",
    ] })], {
      ...oneTask("T1"),
      judge: ["not-a-verdict", { pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] }],
    });
    const delayedJudge = new DelayedFake(judged.scriptPath, {
      judge: { "fake-2": JUDGE_PRIMARY_MS, "fake-1": JUDGE_RETRY_MS },
    });
    await daemon(judged.repo, { adapters: [delayedJudge], runId: "run-telemetry-judge-invocations" });
    const acceptance = gateRows(judged.repo, "run-telemetry-judge-invocations").find((r) => r.gate === "acceptance")!;
    expect(Journal.open(judged.repo, "run-telemetry-judge-invocations").read()
      .filter((e) => e.event === "judge-retry")).toHaveLength(1); // the retry really happened
    expect(acceptance.pass).toBe(true); // and the retry's verdict is what decided the gate
    assertInvocations(acceptance, [
      { channel: "fake:fake-2", delayMs: JUDGE_PRIMARY_MS },
      { channel: "fake:fake-1", delayMs: JUDGE_RETRY_MS },
    ]);

    // review: the declared leaf path makes reviewGate perform changed-path promotion before each
    // dispatch. A test-only git wrapper delays precisely that read; the diff then escapes the leaf
    // class through an allowed deviation, so review still dispatches and retries normally.
    const reviewed = setupRepo(
      [T("T1", { files: ["docs/note.md"] })],
      { tasks: { T1: [{
        shell: `mkdir -p docs && echo note > docs/note.md && echo extra > t1.txt && ${COMMIT} review-telemetry`,
        result: { ok: true, summary: "done" },
      }] } },
      'review: { prefer: ["fakeg:g-1"] }\nscope: { allowDeviations: ["t1.txt"] }\n',
    );
    const fallback = new DelayedFake(reviewed.scriptPath, { review: { "fake-2": REVIEW_RETRY_MS } });
    const garbage = new GarbageReviewer(reviewed.scriptPath, REVIEW_PRIMARY_MS);
    await withDelayedReviewPreprocessing(PREPROCESS_MS, () =>
      daemon(reviewed.repo, { adapters: [fallback, garbage], runId: "run-telemetry-review-invocations" }));
    const review = gateRows(reviewed.repo, "run-telemetry-review-invocations").find((r) => r.gate === "review")!;
    expect(Journal.open(reviewed.repo, "run-telemetry-review-invocations").read()
      .filter((e) => e.event === "review-retry")).toHaveLength(1);
    expect(review.pass).toBe(true);
    assertInvocations(review, [
      { channel: "fakeg:g-1", delayMs: REVIEW_PRIMARY_MS },
      { channel: "fake:fake-2", delayMs: REVIEW_RETRY_MS },
    ]);
  }, 180000);
});

/**
 * One entry per dispatch, in dispatch order, each naming its own channel and its own cost. Two
 * falsifiers live here: a row that blended the pair into one span has a single entry (and that
 * entry's duration is the whole gate), and a row that recorded two spans but only one channel
 * cannot say which seat the recalibration should attribute the slow invocation to.
 */
const PREPROCESS_MS = 1800;
const JUDGE_PRIMARY_MS = 350;
const JUDGE_RETRY_MS = 850;
const REVIEW_PRIMARY_MS = 450;
const REVIEW_RETRY_MS = 950;
const INVOCATION_SLOP_MS = 700;

function assertInvocations(row: GateRow, expected: Array<{ channel: string; delayMs: number }>): void {
  const invocations = row.invocations as Array<{ channel: string; durationMs: number }>;
  expect(invocations).toHaveLength(expected.length);
  expect(invocations.map((i) => i.channel)).toEqual(expected.map((e) => e.channel));
  expect(new Set(invocations.map((i) => i.channel)).size).toBe(expected.length); // primary ≠ retry
  const gateMs = row.durationMs;
  for (const [index, invocation] of invocations.entries()) {
    const delayed = expected[index]!;
    expect(typeof invocation.durationMs).toBe("number");
    // Each value tracks ITS adapter's delay: hardcoded 1ms fails the lower bound, the old wrapper-level
    // clock fails the upper bound by including PREPROCESS_MS, and swapping/blending the pair fails too.
    expect(invocation.durationMs).toBeGreaterThanOrEqual(delayed.delayMs);
    expect(invocation.durationMs).toBeLessThan(delayed.delayMs + INVOCATION_SLOP_MS);
    expect(invocation.durationMs).toBeLessThan(gateMs);
  }
  expect(invocations.reduce((n, i) => n + i.durationMs, 0)).toBeLessThanOrEqual(gateMs);
}

type VerdictDelays = Partial<Record<"judge" | "review", Record<string, number>>>;

/** Fake verdict transport with independently controllable adapter delays by role and model. */
class DelayedFake extends FakeAdapter {
  constructor(scriptPath: string, private readonly delays: VerdictDelays) {
    super(scriptPath);
  }

  override headlessCommand(promptFile: string, model: string): string {
    const prompt = readFileSync(promptFile, "utf8");
    const role = prompt.startsWith("TICKMARKR-JUDGE") ? "judge"
      : prompt.startsWith("TICKMARKR-REVIEW") ? "review"
      : undefined;
    const command = super.headlessCommand(promptFile, model);
    const delayMs = role ? this.delays[role]?.[model] : undefined;
    return delayMs ? `sleep ${delayMs / 1000}; ${command}` : command;
  }
}

/** Delay only reviewGate's leaf-path promotion read; all other daemon git operations remain normal. */
async function withDelayedReviewPreprocessing<T>(delayMs: number, run: () => Promise<T>): Promise<T> {
  const binDir = makeTestTempDir("tickmarkr-delayed-git-");
  const wrapper = join(binDir, "git");
  const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(wrapper, [
    "#!/bin/sh",
    `if [ "$1" = "diff" ] && [ "$2" = "--name-only" ] && [ "$3" = "--no-renames" ]; then sleep ${delayMs / 1000}; fi`,
    'exec "$TICKMARKR_TELEMETRY_REAL_GIT" "$@"',
  ].join("\n"));
  chmodSync(wrapper, 0o755);
  const priorPath = process.env.PATH;
  const priorRealGit = process.env.TICKMARKR_TELEMETRY_REAL_GIT;
  process.env.PATH = `${binDir}:${priorPath ?? ""}`;
  process.env.TICKMARKR_TELEMETRY_REAL_GIT = realGit;
  try {
    return await run();
  } finally {
    if (priorPath === undefined) delete process.env.PATH; else process.env.PATH = priorPath;
    if (priorRealGit === undefined) delete process.env.TICKMARKR_TELEMETRY_REAL_GIT;
    else process.env.TICKMARKR_TELEMETRY_REAL_GIT = priorRealGit;
  }
}

// A reviewer seat that answers WITHOUT the verdict nonce: an adapter id other than "fake" is never
// nonce-augmented by the LLM transport, which is the same unparseable shape a real CLI produces when
// its verdict is cut off. `cheap` keeps it below the implement floor so it never draws WORKER routing;
// review.prefer is what puts it first in the reviewer pick.
class GarbageReviewer extends FakeAdapter {
  override id = "fakeg";
  override vendor = "fakeg";
  constructor(scriptPath: string, private readonly delayMs = 0) {
    super(scriptPath);
  }
  override async probe(): Promise<AuthHealth> {
    return { installed: true, authed: true, version: "fakeg", models: ["g-1"], modelAuth: authedModels(["g-1"]) };
  }
  override channels(): BillingChannel[] {
    return [{ adapter: this.id, vendor: this.vendor, model: "g-1", channel: "sub", tier: "frontier" }];
  }
  override headlessCommand(promptFile: string, model: string): string {
    const command = super.headlessCommand(promptFile, model);
    return this.delayMs ? `sleep ${this.delayMs / 1000}; ${command}` : command;
  }
}


test("a candidate job records the actual suite wait phase manifest cohort and row 560 telemetry", async () => {
  const { settleCandidateRound } = await import("../../src/run/candidate-round.js");
  const { buildChain, readRawStackCommit } = await import("../../src/run/stack-verify.js");
  const { makeRepo } = await import("../helpers/tmprepo.js");
  const repo = makeRepo({ tracked: "base", "vitest.mjs": `
import { writeFileSync } from "node:fs";
const file = "tests/one.test.js";
if (process.argv.includes("list")) console.log(JSON.stringify([{ file }]));
else writeFileSync(process.env.TICKMARKR_TEST_REPORT, JSON.stringify({
  nonce: process.env.TICKMARKR_TEST_NONCE, requested: [file], started: { [file]: 1 },
  completed: { [file]: { at: 2, status: "passed", tests: { passed: 1, failed: 0, skipped: 0 } } },
  scheduling: { [file]: { pool: "forks", singleFork: false } },
  fileDurations: { [file]: { file, project: "fixture", durationMs: 1 } },
  certificate: { at: 3, exitCode: 0, errors: 0, diagnostics: [] },
}));
` });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const base = git("rev-parse", "HEAD");
  git("branch", "integration");
  git("checkout", "-qb", "task");
  writeFileSync(join(repo, "tracked"), "task\n");
  git("commit", "-qam", "task");
  const H = git("rev-parse", "HEAD");
  const taskTree = git("rev-parse", "HEAD^{tree}");
  const E = git("rev-parse", "integration");
  const built = await buildChain(repo, { branch: "integration", expected: E, members: [{ branch: "task", gated: H, message: "candidate" }] });
  if (!built.ok) throw new Error(JSON.stringify(built));
  const S = built.commit;
  const measuredTree = readRawStackCommit(repo, S).tree;
  const journal = Journal.create(repo, "run-20261206-000000-0000000000000001");
  const keys = { runId: journal.runId, engagementKey: "first", joinKey: "join", attempt: 1 };
  const subject = "a".repeat(64);
  journal.append("run-start", undefined, { branch: "integration", baseRef: base, engagementKey: keys.engagementKey, commands: { test: "node ./vitest.mjs run" } });
  journal.append("task-dispatch", "T1", { attempt: 1 });
  journal.append("stack-join", "T1", { ...keys, branch: "task", H, E, taskTree, subject });
  journal.append("stack-close", "T1", { ...keys, closeKey: "close", cap: 1, S, tree: measuredTree, parents: [E, H] });
  const options = { repo, journal, subject,
    job: { ...keys, taskId: "T1", closeKey: "close", rawS: S, engineVersion: "candidate-test" },
    control: { kind: "full-test-deferred" as const, gatedHead: H, roundTree: taskTree },
  };
  const { runWithCommandLease } = await import("../../src/run/lease.js");
  const { runWithVerificationBudget } = await import("../../src/run/git.js");
  const capacity = { forkCap: 2, cores: 4 };
  let waited = false;
  const result = await runWithCommandLease(async (_command, run) => {
    expect(journal.read().some(row => row.event === "phase-start" && row.data.phase === "gate:test")).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 35));
    waited = true;
    return runWithVerificationBudget(capacity, run);
  }, () => settleCandidateRound(options));
  expect(result.kind).toBe("green");
  expect(waited).toBe(true);
  const rows = journal.read();
  const testRow = rows.find(row => row.event === "gate-result");
  expect(testRow?.data).toMatchObject({ manifest: ["tests/one.test.js"], capacity,
    verificationJob: { phases: [{ phase: "discovery" }, { phase: "first-pass" }] },
    manifestCohorts: [{ scheduling: { "tests/one.test.js": { pool: "forks", singleFork: false } } }],
  });
  expect(testRow?.data.suiteWaitMs).toBeGreaterThanOrEqual(25);
  expect(rows.filter(row => row.event === "candidate-invocation-admission").map(row => row.data.capacity)).toEqual([capacity, capacity]);
  expect(rows.find(row => row.event === "test-cost")?.data).toMatchObject({ subject: S, nonce: testRow?.data.nonce });

}, 30_000);
