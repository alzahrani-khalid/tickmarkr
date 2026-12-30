import { constants } from "node:buffer";
import { execSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { SHIPPED_CLI_CATALOG } from "../../src/adapters/catalog.js";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { claudeCode } from "../../src/adapters/claude-code.js";
import { qwen } from "../../src/adapters/qwen.js";
import { adaptersFromCliEntries, getAdapter } from "../../src/adapters/registry.js";
import { shq, type Assignment, type BillingChannel, type WorkerAdapter } from "../../src/adapters/types.js";
import { PLAIN_BANNER } from "../../src/brand.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { checkoutProofLine, inCheckout, OrcaDriver } from "../../src/drivers/orca.js";
import type { ExecutorDriver, Slot } from "../../src/drivers/types.js";
import { type GateVia, runLlmDetailed, SeatLaunchError, REVIEW_FIRST_LIVENESS_MS, REVIEW_SILENT_BYTE_FLOOR, PROMPT_GLYPHS, reviewSeatOutput, setGateCpuAccountantFactoryForTests, resetGateCpuAccountantFactoryForTests, verdictNonceLine } from "../../src/gates/llm.js";
import { captureBaseline } from "../../src/gates/baseline.js";
import { runGates, type GateEvent } from "../../src/gates/run-gates.js";
import { reviewGate } from "../../src/gates/review.js";
import { classifyVerdictCause } from "../../src/gates/verdict-cause.js";
import { validateGraph } from "../../src/graph/schema.js";
import { FakeOrca, steppedTime, withheldProofExec } from "../helpers/fake-orca.js";
import { makeRepo } from "../helpers/tmprepo.js";

/** v3.0.0: the captures were recorded under the tagline of their time. The banner paints today's, so that one row is brought up to date. */
const RECORDED_COPY = "spec in, verified work out.", COPY = PLAIN_BANNER.split("\n")[3]!.trim().replace(/^\S+\s+/, "");
const repainted = (raw: string) => raw.replaceAll(RECORDED_COPY, () => COPY);

class VerdictPane implements ExecutorDriver {
  id = "verdict-pane";
  interactive = true; // a pane driver: the first-liveness beat is armed for panes only (OBS-1177)
  private nonce = "";

  constructor(private readonly output: (nonce: string) => string) {}

  async slot(cwd: string, name: string): Promise<Slot> { return { id: name, name, cwd }; }
  async run(): Promise<void> {}
  async waitOutput(_slot: Slot, pattern: string): Promise<boolean> {
    this.nonce = /TICKMARKR_EXIT_([0-9a-f]+):/.exec(pattern)?.[1] ?? "";
    return true;
  }
  async waitAgentStatus(): Promise<boolean> { return true; }
  async status(): Promise<"unknown"> { return "unknown"; }
  async read(): Promise<string> { return this.output(this.nonce); }
  async notify(): Promise<void> {}
  async close(): Promise<void> {}
  async worktree(): Promise<string> { return ""; }
}

const task = validateGraph({
  version: 1,
  spec: { source: "prd", paths: ["p"], hash: "h" },
  tasks: [{
    id: "T1", title: "review cause", goal: "separate silence from malformed participation",
    shape: "implement", complexity: 8, files: ["src/work.ts"], acceptance: ["works"],
  }],
}).tasks[0];

const author: Assignment = { adapter: "author", model: "author-1", channel: "sub", tier: "frontier" };
const channels: BillingChannel[] = [
  { ...author, vendor: "author-vendor" },
  { adapter: "fake", vendor: "review-vendor", model: "fake-2", channel: "api", tier: "frontier" },
];

function reviewer(): FakeAdapter {
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-review-cause-"));
  const script = join(dir, "script.json");
  writeFileSync(script, JSON.stringify({ tasks: {}, review: { approve: true, issues: [] } }));
  return new FakeAdapter(script);
}

function repoWithCommit(): { repo: string; base: string } {
  const repo = makeRepo({ "src/work.ts": "export const value = 1;\n" });
  const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
  writeFileSync(join(repo, "src/work.ts"), "export const value = 2;\n");
  execSync("git add -A && git commit -m work --no-gpg-sign", { cwd: repo });
  return { repo, base };
}

function via(driver: ExecutorDriver): GateVia {
  return {
    driver,
    nameFor: () => "review-cause",
    labelFor: () => "REVIEW T1",
  };
}

describe("review caller verdict cause", () => {
  test("test: a reviewer that runs past cfg.review.timeoutMs is killed at that value and its row names the configured milliseconds while the default is 900000 whereas a ceiling that ignores the key fails", async () => {
    class SlowReviewer extends FakeAdapter {
      override headlessCommand(): string { return "sleep 1"; }
    }
    const { repo, base } = repoWithCommit();
    const script = join(mkdtempSync(join(tmpdir(), "tickmarkr-review-timeout-")), "script.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const slow = new SlowReviewer(script);
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.review.timeoutMs = 25;
    const row = await reviewGate(task, repo, base, author, channels, [slow], cfg);

    expect(DEFAULT_CONFIG.review.timeoutMs).toBe(900_000);
    // ANL-022 §3 T1 #3 (EV, T-F1): the former 1 s ceiling is gone. The long path — the 25 ms key
    // ignored, the sleep-1 reviewer finishing — is rejected by the witness row itself: cause silent
    // at timeoutMs 25 and the configured 25ms named in its details.
    expect(row).toMatchObject({ pass: false, meta: { cause: "silent", timeoutMs: 25 } });
    expect(row.details).toContain("killed at review.timeoutMs 25 ms");
  });

  test("test: a reviewer killed at the ceiling carries cause timeout and a reviewer whose process exits nonzero with banner-only bytes carries cause startup-failure while a nonce-bearing but malformed verdict keeps cause malformed-verdict and an empty output keeps cause empty-output whereas a classifier that reads bytes alone fails", async () => {
    class ProcessReviewer extends FakeAdapter {
      constructor(scriptPath: string, private readonly command: string) { super(scriptPath); }
      headlessCommand(): string { return this.command; }
    }
    const nonce = "deadbeef";
    const script = join(mkdtempSync(join(tmpdir(), "tickmarkr-review-process-")), "script.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const timed = await runLlmDetailed(new ProcessReviewer(script, "printf banner; sleep 1"), "fake-2", "review", process.cwd(), undefined, 20);
    const startup = await runLlmDetailed(new ProcessReviewer(script, "printf banner; exit 2"), "fake-2", "review", process.cwd(), undefined, 5_000);
    // the startup case exits at once; its ceiling is only a bound, wide enough for a slow hosted runner to start a shell (CI 44719977408 read it as a timeout at 200 ms; queue row 527)

    expect(timed.timedOut).toBe(true);
    expect(classifyVerdictCause(timed.output, nonce, "approve", timed)).toBe("timeout");
    expect(classifyVerdictCause(startup.output, nonce, "approve", startup)).toBe("startup-failure");
    expect(classifyVerdictCause(`{"nonce":"${nonce}","approve":true,broken`, nonce, "approve", { exitCode: 2 })).toBe("malformed-verdict");
    expect(classifyVerdictCause("", nonce, "approve", { exitCode: 0 })).toBe("empty-output");
  });

  test("the review caller branches on the cause, so a silent review is recorded as a dispatch failure rather than a rejection, while a structurally valid but malformed verdict still fails closed", async () => {
    const { repo, base } = repoWithCommit();
    const fake = reviewer();
    const silent = await reviewGate(
      task, repo, base, author, channels, [fake], DEFAULT_CONFIG,
      via(new VerdictPane((nonce) => `TICKMARKR_EXIT_${nonce}:0`)),
    );
    const malformed = await reviewGate(
      task, repo, base, author, channels, [fake], DEFAULT_CONFIG,
      via(new VerdictPane((nonce) => `{"nonce":"${nonce}","approve":true, definitely-not-json\nTICKMARKR_EXIT_${nonce}:0`)),
    );

    expect(silent.pass).toBe(false);
    expect(silent.meta?.cause).toBe("no-verdict");
    expect(silent.details).toMatch(/review dispatch failed/i);
    expect(silent.details).not.toMatch(/requested changes|approval rejected/i);

    expect(malformed.pass).toBe(false);
    expect(malformed.meta?.cause).toBe("malformed-verdict");
    expect(malformed.details).toMatch(/review output unparseable/i);
    expect(malformed.details).not.toMatch(/dispatch failed/i);
  });
});

const PREAMBLE = `export HERDR_WORKSPACE_ID='wZ'; export TICKMARKR_PANE_IDENTITY='review · T1 · attempt 0 · run-test'; bash /tmp/tickmarkr-llm-test/dispatch.sh
TICKMARKR_START_1234
${PLAIN_BANNER}
review · T1 · attempt 0 · run-test
`;

// Advance the transport's clock per requested wait; no actual 900-second processes or fake FS timers.
class ClockedPane extends VerdictPane {
  elapsed = 0;
  closed = 0;
  constructor(private text: string, private initialText = PREAMBLE.split("\n")[0]!) { super(() => text); }
  // The pre-wait read can catch the dispatch echo or a banner still being painted.
  initialRead = true;
  override async waitOutput(_slot: Slot, _pattern: string, timeoutMs = 0): Promise<boolean> {
    this.elapsed += timeoutMs;
    return false;
  }
  override async read(): Promise<string> {
    if (this.initialRead) {
      this.initialRead = false;
      return this.initialText;
    }
    return this.text;
  }
  override async close(): Promise<void> { this.closed++; }
}

// The first seat reads the clocked capture; the replacement seat answers a valid verdict at once.
class ReplacementPane extends ClockedPane {
  seats = 0;
  private replacementNonce = "";
  override async slot(cwd: string, name: string): Promise<Slot> {
    this.seats++;
    return super.slot(cwd, name);
  }
  override async waitOutput(slot: Slot, pattern: string, timeoutMs = 0): Promise<boolean> {
    if (this.seats === 1) return super.waitOutput(slot, pattern, timeoutMs);
    this.replacementNonce = /TICKMARKR_EXIT_([0-9a-f]+):/.exec(pattern)![1]!;
    return true;
  }
  override async read(): Promise<string> {
    if (this.seats === 1) return super.read();
    return JSON.stringify({ nonce: this.replacementNonce, approve: true, findings: [] });
  }
}

// Queue row 184: a print mode that buffers its whole output (`claude -p --output-format text`) shows only the launch
// preamble until it exits, then everything at once; `exitsAt` undefined is a buffering seat that never exits.
class BufferingPane extends ClockedPane {
  private verdictNonce = "";
  constructor(private readonly preamble: string, private readonly exitsAt: number | undefined) { super(preamble, preamble); }
  override async waitOutput(slot: Slot, pattern: string, timeoutMs = 0): Promise<boolean> {
    if (this.exitsAt !== undefined && this.elapsed + timeoutMs >= this.exitsAt) {
      this.elapsed = this.exitsAt;
      this.verdictNonce = /TICKMARKR_EXIT_([0-9a-f]+):/.exec(pattern)![1]!;
      return true;
    }
    return super.waitOutput(slot, pattern, timeoutMs);
  }
  override async read(): Promise<string> {
    if (!this.verdictNonce) return super.read();
    return `${this.preamble}${JSON.stringify({ nonce: this.verdictNonce, approve: true, findings: [] })}\n`;
  }
}

// The beat is bytes-only: a moving or unmeasurable dispatch tree changes nothing.
const flatTree = () => ({ async start() {}, async stop() {}, read: () => ({ cpu: { ms: 40, resolutionMs: 10 }, gaps: 0 }) });
const busyTree = (pane: ClockedPane) => ({
  async start() {}, async stop() {}, read: () => ({ cpu: { ms: 40 + pane.elapsed, resolutionMs: 10 }, gaps: 0 }),
});

async function clockedReview(text: string, ceiling: number, artifacts?: string, initialText?: string, tree = flatTree, seat: WorkerAdapter = reviewer(), pane: ClockedPane = new ClockedPane(text, initialText), pool = channels) {
  const { repo, base } = repoWithCommit();
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.review.timeoutMs = ceiling;
  const origin = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => origin + pane.elapsed);
  setGateCpuAccountantFactoryForTests(() => tree(pane));
  try {
    const row = await reviewGate(task, repo, base, author, pool, [seat], cfg,
      { ...via(pane), keep: true }, [], artifacts);
    return { row, pane };
  } finally {
    clock.mockRestore();
    resetGateCpuAccountantFactoryForTests();
  }
}

// The initial read lands wherever the pane happens to be: on the dispatch echo, part-way through the
// banner rows, or on a complete banner whose identity line has not been painted yet. Every one of
// those is the harness writing, and the running byte count is a Math.max — a single capture counted
// wrong is retained for the whole call and buys a silent seat its full ceiling.
const MID_PAINT = [
  PREAMBLE.split("\n")[0]!,
  PLAIN_BANNER.split("\n").slice(0, 2).join("\n"),
  PLAIN_BANNER.split("\n").slice(0, 2).join("\n") + "\n\u2597\u2584 \u2584\u2588",
  // A pane read is line-terminated, so a row caught mid-word arrives with its own newline.
  PLAIN_BANNER.slice(0, PLAIN_BANNER.indexOf("verified wo") + "verified wo".length) + "\n",
  PLAIN_BANNER,
];

function qwenFixtureRows(name: string): string[] {
  return readFileSync(new URL(`../fixtures/qwen/${name}`, import.meta.url), "utf8").trimEnd().split("\n");
}

// Row 135(a): the orca launch preamble, built from the production constructors. Run 1223's dead qwen seats
// (T2, T3) recorded exactly this: an empty row, the checkout frame, the banner, a blank row, the bare
// identity row, then qwen 0.25.1's SAFE MODE and yolo rows, 906 B with no trailing newline. The checkout
// path here is synthetic but keeps the recorded 135 bytes, so the frame keeps its three-digit declared length
// (a 294 B row) and the capture its 906 B; only the hex payload differs from the recording.
const [SAFE_ROW, YOLO_0_21] = qwenFixtureRows("safe-mode.stderr") as [string, string];
const YOLO_0_25 = qwenFixtureRows("safe-mode-0.25.1.stderr")[1]!;
const CHECKOUT_1223 = "/tmp/tickmarkr-review-cause/synthetic-checkout-sized-to-the-recorded-135-byte-length/tickmarkr-run-20261015-011134-0000000000001223--T2";
const FRAME = checkoutProofLine(CHECKOUT_1223);
// A repainted echo keeps the printf argument's head: "_CHECKOUT <length>:" and the path's first two bytes in hex.
const REPAINTED_FRAME_ARG = FRAME.slice("TICKMARKR".length, FRAME.indexOf(":") + 5);
const ORCA_PREAMBLE = `\n${FRAME}\n${PLAIN_BANNER}\ntickmarkr\n`;
const RUN_1223_CAPTURE = `${ORCA_PREAMBLE}${SAFE_ROW}\n${YOLO_0_25}`;
// The shell's echo of the typed launch line above the frame: typed whole, and repainted as run 269 recorded it.
const LAUNCH_ECHOES = [
  inCheckout(CHECKOUT_1223, "export VITEST_MAX_FORKS='2'; bash '/tmp/tickmarkr-llm-x/dispatch.sh'"),
  `patch.sh'\\''cd ${shq(CHECKOUT_1223)}    printf '%s%s\\n'           '${REPAINTED_FRAME_ARG}'export VITEST_MAX_FORKS='2d'6'56'; bash '36'/tmp/tickmarkr-llm-x/dispatch.sh'  ''`,
];
const qwenSeat = () => Object.assign(reviewer(), { harnessBannerRows: qwen.harnessBannerRows });

test("test: a pane capture holding the dispatch echo, the qwen SAFE MODE banner rows from the recorded fixture and the identity line measures zero seat-authored bytes at every read position, while the same capture followed by one seat-authored word measures that word's bytes, so a banner row measured as seat output fails", () => {
  const dispatch = PREAMBLE.split("\n")[0]!;
  // Row 135(a): every recorded fixture — qwen 0.21.15 and qwen 0.25.1 — is swept, each row declared verbatim.
  for (const name of ["safe-mode.stderr", "safe-mode-0.25.1.stderr"]) {
    const recordedRows = qwenFixtureRows(name);
    expect(recordedRows, name).toHaveLength(2);
    for (const row of recordedRows) expect(qwen.harnessBannerRows, name).toContain(row);
    const harness = `${dispatch}\n${recordedRows.join("\n")}\nreview · T1 · attempt 0 · run-test\n`;
    const wrong: string[] = [];
    for (let n = 1; n <= harness.length; n++) {
      for (const capture of [harness.slice(0, n), harness.slice(0, n).replace(/\n$/, "") + "\n"]) {
        const measured = reviewSeatOutput(capture, "test-nonce", qwen.harnessBannerRows);
        if (measured !== "") wrong.push(`@${n}: ${JSON.stringify(measured)}`);
      }
    }
    expect(wrong, name).toEqual([]);
    expect(reviewSeatOutput(`${harness}verdict`, "test-nonce", qwen.harnessBannerRows), name).toBe("verdict");
    expect(Buffer.byteLength(reviewSeatOutput(`${harness}verdict`, "test-nonce", qwen.harnessBannerRows)), name).toBe(7);
  }
});

test("test: a pane review whose capture holds only the orca launch preamble and the qwen 0.25.1 banner rows as run 1223 recorded them is re-routed at the first liveness beat with cause launch-never-started, zero seat-authored bytes and a review-pool-demotion note for that seat at its first strike, and the same capture killed at a ceiling under the beat is recorded cause silent with zero bytes, while that capture followed by one seat-authored row of sixty-four bytes runs to its ceiling as truncated, so a seat whose checkout row or yolo warning counts as its output fails", async () => {
  expect(Buffer.byteLength(CHECKOUT_1223)).toBe(135);
  expect(Buffer.byteLength(RUN_1223_CAPTURE)).toBe(906 - Buffer.byteLength(RECORDED_COPY) + Buffer.byteLength(COPY));
  expect(reviewSeatOutput(RUN_1223_CAPTURE, "test-nonce", qwen.harnessBannerRows)).toBe("");
  // The named failure: a grammar without the 0.25.1 declaration counts the yolo warning as the seat's.
  expect(reviewSeatOutput(RUN_1223_CAPTURE, "test-nonce", qwen.harnessBannerRows.slice(0, 2))).toBe(YOLO_0_25);

  const beat = await clockedReview(RUN_1223_CAPTURE, 900_000, undefined, RUN_1223_CAPTURE, undefined, qwenSeat());
  expect(beat.row.meta).toMatchObject({ cause: "launch-never-started", seatAuthoredBytes: 0, infra: true });
  expect(beat.pane.elapsed).toBe(REVIEW_FIRST_LIVENESS_MS);
  expect(beat.pane.closed).toBe(1);

  const ceiling = await clockedReview(RUN_1223_CAPTURE, 10_000, undefined, RUN_1223_CAPTURE, undefined, qwenSeat());
  expect(ceiling.row.meta).toMatchObject({ cause: "silent", seatAuthoredBytes: 0, timeoutMs: 10_000 });
  expect(ceiling.pane.elapsed).toBe(10_000);

  const own = "x".repeat(REVIEW_SILENT_BYTE_FLOOR);
  expect(Buffer.byteLength(own)).toBe(64);
  const working = await clockedReview(`${RUN_1223_CAPTURE}\n${own}`, 900_000, undefined, RUN_1223_CAPTURE, undefined, qwenSeat());
  expect(working.row.meta).toMatchObject({ cause: "timeout", seatAuthoredBytes: 64 });
  expect(working.pane.elapsed).toBe(900_000);

  // First strike: the dead seat is demoted and re-routed to the replacement at the beat.
  const { repo, base } = repoWithCommit();
  const pane = new ReplacementPane(RUN_1223_CAPTURE, RUN_1223_CAPTURE);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => 1_800_000_000_000 + pane.elapsed);
  const events: GateEvent[] = [];
  setGateCpuAccountantFactoryForTests(() => flatTree());
  try {
    const replacement = Object.assign(reviewer(), { id: "replacement", vendor: "replacement-vendor" });
    const demoted = new Set<string>();
    const round = await runGates({ ...task, gates: ["review"] }, {
      worktree: repo, baseRef: base, author, channels: [...channels,
        { adapter: "replacement", vendor: "replacement-vendor", model: "replacement-1", tier: "frontier", channel: "api" }],
      adapters: [qwenSeat(), replacement], cfg: DEFAULT_CONFIG, commands: {},
      baseline: await captureBaseline(repo, {}), result: { ok: true, summary: "work", raw: "", deviations: [] },
      via: via(pane), demotedReviewers: demoted, onGate: (event) => { events.push(event); },
    });
    expect(pane.seats).toBe(2);
    expect(pane.elapsed).toBe(REVIEW_FIRST_LIVENESS_MS);
    expect(round.results.find((row) => row.gate === "review")).toMatchObject({ pass: true,
      meta: { reviewRetry: { flaked: "fake:fake-2", retried: "replacement:replacement-1" } } });
    expect(demoted.has("fake:fake-2")).toBe(true);
    expect(events.filter((event) => event.phase === "note" && event.name === "review-pool-demotion")).toMatchObject([
      { payload: { reviewer: "fake:fake-2", cause: "launch-never-started", seatAuthoredBytes: 0 } },
    ]);
  } finally {
    clock.mockRestore();
    resetGateCpuAccountantFactoryForTests();
  }
});

test("test: a pane review by an adapter whose print mode buffers its whole output until exit is not re-routed at the first liveness beat while it has written nothing and passes on the verdict it prints at exit, the same buffering seat that never exits ends at its ceiling as silent with zero seat bytes, and an adapter that does not buffer is still re-routed at that beat, so a beat that kills a working buffering reviewer fails", async () => {
  // Claude gate seats stream now; synthetic buffering adapters still retain the generic exemption.
  expect(claudeCode.paneReviewBuffersOutput).toBeUndefined();
  expect(qwen.paneReviewBuffersOutput).toBeUndefined();
  const buffering = () => Object.assign(reviewer(), { paneReviewBuffersOutput: true });
  expect(reviewSeatOutput(ORCA_PREAMBLE, "test-nonce", [])).toBe("");

  // Working: nothing of its own for two minutes, past the beat, then its whole verdict at exit.
  const working = await clockedReview(ORCA_PREAMBLE, 900_000, undefined, ORCA_PREAMBLE, undefined, buffering(), new BufferingPane(ORCA_PREAMBLE, 120_000));
  expect(working.row.pass).toBe(true);
  expect(working.row.meta?.cause).not.toBe("launch-never-started");
  expect(working.pane.elapsed).toBe(120_000);
  expect(working.pane.elapsed).toBeGreaterThan(REVIEW_FIRST_LIVENESS_MS);

  // Dead: a buffering seat that never exits is bounded by its ceiling, never held open past it.
  const dead = await clockedReview(ORCA_PREAMBLE, 300_000, undefined, ORCA_PREAMBLE, undefined, buffering(), new BufferingPane(ORCA_PREAMBLE, undefined));
  expect(dead.row.meta).toMatchObject({ cause: "silent", seatAuthoredBytes: 0, timeoutMs: 300_000 });
  expect(dead.pane.elapsed).toBe(300_000);

  // Not buffering: the same preamble-only seat is still re-routed at the beat (2.8.3's row 135(a) behaviour).
  const plain = await clockedReview(ORCA_PREAMBLE, 900_000, undefined, ORCA_PREAMBLE, undefined, reviewer(), new BufferingPane(ORCA_PREAMBLE, 120_000));
  expect(plain.row.meta).toMatchObject({ cause: "launch-never-started", seatAuthoredBytes: 0, infra: true });
  expect(plain.pane.elapsed).toBe(REVIEW_FIRST_LIVENESS_MS);
});

test("row 358: a declared catalog reviewer survives the first pane liveness beat and approves at three minutes while an undeclared catalog reviewer is rerouted at that beat", async () => {
  // Queue row 358; D-2184 add.14: reproduce omp's Working... pane with a catalog fixture and injected clock.
  const catalogSeat = (buffers: boolean) => adaptersFromCliEntries([{
    id: "fake", binary: "fake", identity: "^fake", vendor: "review-vendor",
    drive: {
      headless: "fake --model {model} --prompt-file {promptFile}", interactive: null,
      trustDialog: { kind: "none", reason: "fake catalog reviewer; no process is launched" },
      ...(buffers ? { paneReviewBuffersOutput: true as const } : {}),
    },
  }])[0]!;
  const capture = `${ORCA_PREAMBLE}Working...\n`;
  const buffered = await clockedReview(capture, 900_000, undefined, capture, undefined, catalogSeat(true), new BufferingPane(capture, 180_000));
  expect(buffered.row.pass).toBe(true);
  expect(buffered.pane.elapsed).toBe(180_000);
  expect(buffered.pane.closed).toBe(0);

  const undeclared = await clockedReview(capture, 900_000, undefined, capture, undefined, catalogSeat(false), new BufferingPane(capture, 180_000));
  expect(undeclared.row.meta).toMatchObject({ cause: "silent", seatAuthoredBytes: 11, infra: true });
  expect(undeclared.pane.elapsed).toBe(REVIEW_FIRST_LIVENESS_MS);
  expect(undeclared.pane.closed).toBe(1);
});

test("test: an agy review seat silent past the first liveness beat on a pane driver is never closed as a launch that never started", async () => {
  const agy = getAdapter("agy", adaptersFromCliEntries(SHIPPED_CLI_CATALOG));
  const pool: BillingChannel[] = [
    { ...author, vendor: "author-vendor" },
    { adapter: agy.id, model: "agy-review-model", vendor: "review-vendor", channel: "api", tier: "frontier" },
  ];
  const exitsAt = REVIEW_FIRST_LIVENESS_MS * 2;
  const pane = new BufferingPane(ORCA_PREAMBLE, exitsAt);
  const { row } = await clockedReview(ORCA_PREAMBLE, 900_000, undefined, ORCA_PREAMBLE, undefined, agy, pane, pool);

  expect(row).toMatchObject({ pass: true, meta: { reviewer: "agy:agy-review-model" } });
  expect(pane.elapsed).toBe(exitsAt);
  expect(pane.closed).toBe(0);
});

test("test: every orca launch preamble measures zero seat-authored bytes at every read position after launch, bare and line-terminated, the checkout frame row with or without an empty row above it, the same frame still painting as the last row, and the launch echo naming the frame's own checkout directly above the frame, each followed by the banner, the blank row and the bare identity row, with qwen's SAFE MODE row and either recorded yolo wording or with no adapter rows, while each complete preamble followed by one seat word measures exactly that word's bytes", () => {
  const tails: Array<[string, string, readonly string[]]> = [
    ["SAFE MODE + 0.21.15 yolo", `\n${SAFE_ROW}\n${YOLO_0_21}`, qwen.harnessBannerRows],
    ["SAFE MODE + 0.25.1 yolo", `\n${SAFE_ROW}\n${YOLO_0_25}`, qwen.harnessBannerRows],
    ["no adapter rows, qwen declared", "", qwen.harnessBannerRows],
    ["no adapter rows, none declared", "", []],
  ];
  // [shape, rows above the frame, first read position]: without an echo the frame is swept from its first
  // byte (still painting as the last row); behind an echo, from the read that holds the complete frame —
  // the driver returns only then, and an echo over a frame still painting is a declared residual.
  const heads: Array<[string, string, (capture: string) => number]> = [
    ["frame", "", () => 1],
    ["empty row + frame", "\n", () => 1],
    ...LAUNCH_ECHOES.map((echo, i): [string, string, (capture: string) => number] =>
      [`launch echo ${i} + frame`, `${echo}\n`, () => echo.length + 1 + FRAME.length]),
  ];
  const wrong: string[] = [];
  let swept = 0;
  for (const [headName, head, from] of heads) {
    for (const [tailName, tail, rows] of tails) {
      const capture = `${head}${FRAME}\n${PLAIN_BANNER}\ntickmarkr${tail}`;
      const shape = `${headName} / ${tailName}`;
      for (let n = from(capture); n <= capture.length; n++) {
        for (const read of [capture.slice(0, n), capture.slice(0, n).replace(/\n$/, "") + "\n"]) {
          swept++;
          const measured = reviewSeatOutput(read, "test-nonce", rows);
          if (measured !== "") wrong.push(`${shape} @${n}: ${Buffer.byteLength(measured)} B ${JSON.stringify(measured.slice(0, 40))}`);
        }
      }
      expect(reviewSeatOutput(`${capture}\nword`, "test-nonce", rows), shape).toBe("word");
      expect(Buffer.byteLength(reviewSeatOutput(`${capture}\nword`, "test-nonce", rows)), shape).toBe(4);
    }
  }
  expect(wrong.slice(0, 20)).toEqual([]);
  expect(swept).toBeGreaterThan(heads.length * tails.length * FRAME.length);
  // The frame still painting, cut at each of its fields, with and without the empty row above it.
  for (const k of ["T".length, "TICKMARKR_C".length, "TICKMARKR_CHECKOUT ".length, "TICKMARKR_CHECKOUT 13".length,
    FRAME.indexOf(":") + 1, FRAME.length - 1]) {
    for (const read of [FRAME.slice(0, k), `\n${FRAME.slice(0, k)}`, `\n${FRAME.slice(0, k)}\n`]) {
      expect(reviewSeatOutput(read, "test-nonce", qwen.harnessBannerRows), JSON.stringify(read)).toBe("");
    }
  }
  // A checkout holding two-, three- and four-byte characters: every cut of its frame, mid-character and
  // mid-byte included, is still a prefix checkoutProofLine prints.
  const unicodeFrame = checkoutProofLine("/tmp/é—😀 review");
  for (let k = 1; k < unicodeFrame.length; k++) {
    for (const read of [unicodeFrame.slice(0, k), `\n${unicodeFrame.slice(0, k)}`, `\n${unicodeFrame.slice(0, k)}\n`]) {
      expect(reviewSeatOutput(read, "test-nonce", qwen.harnessBannerRows), JSON.stringify(read)).toBe("");
    }
  }
  expect(reviewSeatOutput(`\n${unicodeFrame}\n${PLAIN_BANNER}\ntickmarkr\nword`, "test-nonce", qwen.harnessBannerRows)).toBe("word");
});

test("test: rows that only resemble the orca preamble count in full, a first row that does not name the next frame's checkout, an echo naming another checkout, an echo-shaped first row with no frame row directly under it, a frame row after the banner, the identity row or a qwen row, a second frame row, a frame row whose declared length disagrees with its hex, whose hex is uppercase or which lacks its terminator, a yolo warning in a wording neither recorded qwen version printed, and after either preamble a recorded qwen row repeated or out of render order, a yolo row twice in either wording or a declared row after a later one, which counts exactly from its first such row whether it ends the capture bare or line-terminated, so a strip that drops any of them fails", () => {
  const rest = `\n${PLAIN_BANNER}\ntickmarkr`;
  const typedEcho = LAUNCH_ECHOES[0]!;
  const length = Buffer.byteLength(CHECKOUT_1223);
  const hex = Buffer.from(CHECKOUT_1223, "utf8").toString("hex");
  const thirdWording = "Warning: running headless with --yolo / approval-mode=yolo and no sandbox. Something else entirely.";
  // [case, harness rows before it, the first row that must count, rows after it]. Each case is measured with
  // the rows after it and, where the row is not a frame still painting, as the capture's last row too.
  const cases: Array<[string, string, string, string]> = [
    ["first row is seat text", "", "seat says hi", `\n${FRAME}${rest}`],
    ["first row is the echo repainted without its cd path", "", `patch.sh'\\''    printf '%s%s\\n'  '${REPAINTED_FRAME_ARG}'`, `\n${FRAME}${rest}`],
    ["echo naming another checkout", "", inCheckout("/elsewhere/tickmarkr-run-x--T9", "bash '/tmp/x/dispatch.sh'"), `\n${FRAME}${rest}`],
    ["echo naming a checkout the frame's extends", "", typedEcho, `\n${checkoutProofLine(`${CHECKOUT_1223}0`)}${rest}`],
    ["echo with an empty row under it", "", typedEcho, `\n\n${FRAME}${rest}`],
    ["echo with seat text under it", "", typedEcho, "\nI reviewed it."],
    ["echo below an earlier non-blank row", "\n", "seat text", `\n${typedEcho}\n${FRAME}${rest}`],
    ["frame after the banner", `\n${FRAME}\n${PLAIN_BANNER}`, FRAME, "\ntickmarkr"],
    ["frame after a banner with none before it", PLAIN_BANNER, FRAME, "\ntickmarkr"],
    ["frame after the identity row", ORCA_PREAMBLE, FRAME, `\n${SAFE_ROW}`],
    ["frame after a qwen row", `${ORCA_PREAMBLE}${SAFE_ROW}\n`, FRAME, `\n${YOLO_0_25}`],
    ["second frame row", `\n${FRAME}\n`, FRAME, rest],
    ["declared length above its hex", "\n", `TICKMARKR_CHECKOUT ${length + 1}:${hex};`, rest],
    ["declared length below its hex", "\n", `TICKMARKR_CHECKOUT ${length - 1}:${hex};`, rest],
    ["uppercase hex", "\n", `TICKMARKR_CHECKOUT ${length}:${hex.toUpperCase()};`, rest],
    ["frame without its terminator", "\n", FRAME.slice(0, -1), rest],
    // Trailing whitespace never completes a frame, extends its prefix or lets an echo above it pass.
    ["frame with a trailing space", "\n", `${FRAME} `, rest],
    ["frame with a trailing tab", "\n", `${FRAME}\t`, rest],
    ["frame without its terminator, a space in its place", "\n", `${FRAME.slice(0, -1)} `, rest],
    ["echo above a frame with a trailing space", "", typedEcho, `\n${FRAME} ${rest}`],
    // Payloads checkoutProofLine can never print: not UTF-8, or an open sequence the length cannot close.
    ["a byte no UTF-8 holds", "\n", "TICKMARKR_CHECKOUT 1:ff", rest],
    ["a whole payload no UTF-8 holds", "\n", `TICKMARKR_CHECKOUT 24:${"ff".repeat(24)}`, rest],
    ["a terminated payload no UTF-8 holds", "\n", "TICKMARKR_CHECKOUT 1:ff;", rest],
    ["an encoded surrogate", "\n", "TICKMARKR_CHECKOUT 3:eda0", rest],
    ["a two-byte sequence opened in a one-byte frame", "\n", "TICKMARKR_CHECKOUT 1:c3", rest],
    ["a four-byte sequence opened in a three-byte frame", "\n", "TICKMARKR_CHECKOUT 3:f09f", rest],
    ["a third yolo wording", `${ORCA_PREAMBLE}${SAFE_ROW}\n`, thirdWording, ""],
  ];
  // Declared lengths checkoutProofLine can never print: unsafe, non-finite once parsed, or one past the longest
  // row the runtime's string limit holds. Each counts whether its hex is absent, empty, valid or not UTF-8.
  for (const digits of ["9007199254740993", "9".repeat(37), "9".repeat(309), String(longestFrameLength() + 1)]) {
    for (const payload of ["", ":", ":ff", ":f09f", ":c3", ":ed"]) {
      cases.push([`declared length ${digits.slice(0, 20)}… (${digits.length} digits) then ${JSON.stringify(payload)}`, "\n", `TICKMARKR_CHECKOUT ${digits}${payload}`, rest]);
    }
  }
  // A recorded qwen row repeated or out of render order, after either preamble: [case, rows, first that counts].
  const S = SAFE_ROW, O = YOLO_0_21, N = YOLO_0_25;
  const sequences: Array<[string, string[], number]> = [
    ["SAFE MODE twice", [S, S], 1],
    ["0.21.15 yolo twice", [S, O, O], 2], ["0.25.1 yolo twice", [S, N, N], 2],
    ["0.21.15 yolo twice without SAFE MODE", [O, O], 1], ["0.25.1 yolo twice without SAFE MODE", [N, N], 1],
    ["SAFE MODE after the 0.21.15 yolo", [O, S], 1], ["SAFE MODE after the 0.25.1 yolo", [N, S], 1],
    ["0.21.15 yolo after the 0.25.1 yolo", [N, O], 1], ["0.21.15 yolo after SAFE MODE and the 0.25.1 yolo", [S, N, O], 2],
  ];
  for (const [pre, preamble] of [["orca", ORCA_PREAMBLE], ["herdr", PREAMBLE]] as const) {
    for (const [name, rows, first] of sequences) {
      cases.push([`${pre}: ${name}`, preamble + rows.slice(0, first).map((r) => `${r}\n`).join(""), rows.slice(first).join("\n"), ""]);
    }
  }
  const wrong: string[] = [];
  for (const [name, harness, first, after] of cases) {
    // A last row lacking only the frame's terminator IS the frame still painting (zero, swept above).
    const ends = first === FRAME.slice(0, -1) ? [after] : [after, ""];
    for (const tail of new Set(ends)) {
      for (const terminator of ["", "\n"]) {
        const capture = `${harness}${first}${tail}${terminator}`;
        const measured = reviewSeatOutput(capture, "test-nonce", qwen.harnessBannerRows);
        if (measured !== capture.slice(harness.length)) {
          wrong.push(`${name}${tail === "" ? " (last row)" : ""}${terminator ? " terminated" : " bare"}: ${Buffer.byteLength(measured)} B, expected ${Buffer.byteLength(capture.slice(harness.length))}`);
        }
      }
    }
  }
  expect(wrong).toEqual([]);
  // Control: the legal sequences the same preambles carry measure zero, so every row above counts for its own reason.
  for (const preamble of [ORCA_PREAMBLE, PREAMBLE]) {
    for (const rows of [[S, O], [S, N], [S, O, N], [N], [O]]) {
      expect(reviewSeatOutput(preamble + rows.join("\n"), "test-nonce", qwen.harnessBannerRows)).toBe("");
    }
  }
  // Control: the longest declared length the runtime can print is still a frame painting, bare and terminated.
  for (const payload of ["", ":", ":f09f", ":c3"]) {
    for (const read of [`\nTICKMARKR_CHECKOUT ${longestFrameLength()}${payload}`, `\nTICKMARKR_CHECKOUT ${longestFrameLength()}${payload}\n`]) {
      expect(reviewSeatOutput(read, "test-nonce", qwen.harnessBannerRows), JSON.stringify(read)).toBe("");
    }
  }
});

// The largest n whose checkoutProofLine row — `TICKMARKR_CHECKOUT <n>:`, 2n hex digits, `;` — fits one string.
function longestFrameLength(): number {
  let n = Math.floor(constants.MAX_STRING_LENGTH / 2);
  while (`TICKMARKR_CHECKOUT ${n}:`.length + 2 * n + 1 > constants.MAX_STRING_LENGTH) n--;
  return n;
}

test("test: a headless review whose qwen stand-in writes the SAFE MODE row and either recorded yolo wording to stderr and outlives the ceiling is recorded cause silent with zero seat-authored bytes, while the same stand-in writing one more stderr row of its own is recorded truncated with that row's bytes, so a headless seat whose yolo warning counts as output fails", async () => {
  class StderrQwen extends FakeAdapter {
    harnessBannerRows = qwen.harnessBannerRows;
    constructor(scriptPath: string, private readonly rows: string[]) { super(scriptPath); }
    override headlessCommand(): string { return `printf '%s\\n' ${this.rows.map(shq).join(" ")} >&2; sleep 10`; }
  }
  const { repo, base } = repoWithCommit();
  const script = join(mkdtempSync(join(tmpdir(), "tickmarkr-headless-qwen-")), "script.json");
  writeFileSync(script, JSON.stringify({ tasks: {} }));
  const artifacts = mkdtempSync(join(tmpdir(), "tickmarkr-headless-qwen-raw-"));
  const cfg = structuredClone(DEFAULT_CONFIG);
  // The budget lets a login shell on a loaded host print both rows before the ceiling kills its tree.
  cfg.review.timeoutMs = 2_000;
  const own = "my own stderr row";
  for (const yolo of [YOLO_0_21, YOLO_0_25]) {
    const silent = await reviewGate(task, repo, base, author, channels, [new StderrQwen(script, [SAFE_ROW, yolo])], cfg,
      undefined, [], artifacts);
    expect(silent.meta).toMatchObject({ cause: "silent", seatAuthoredBytes: 0 });
    // The stand-in did write both rows before the ceiling killed it: the zero is measured, not an empty read.
    expect(readFileSync(String(silent.meta?.rawPath), "utf8")).toContain(`${SAFE_ROW}\n${yolo}`);

    const truncated = await reviewGate(task, repo, base, author, channels, [new StderrQwen(script, [SAFE_ROW, yolo, own])], cfg,
      undefined, [], artifacts);
    expect(truncated.meta).toMatchObject({ cause: "timeout", seatAuthoredBytes: Buffer.byteLength(own) });
  }
});

test("no read position inside the preamble measures a seat-authored byte", () => {
  // Hand-picked shapes only prove the positions someone thought of; the running Math.max means ONE
  // miscounted position is enough to hold a silent seat to its ceiling. Sweep every one of them, in
  // the three shapes a pane read returns: bare, after the dispatch echo, and newline-terminated.
  const echo = PREAMBLE.split("\n")[0]! + "\n";
  const counted: string[] = [];
  for (let n = 1; n <= PLAIN_BANNER.length; n++) {
    const partial = PLAIN_BANNER.slice(0, n);
    for (const capture of [partial, echo + partial, echo + partial + "\n"]) {
      if (reviewSeatOutput(capture, "test-nonce").length > 0) counted.push(JSON.stringify(capture));
    }
  }
  expect(counted).toEqual([]);
  // The boundary is the preamble's, not a ban on the banner's text: the seat's own first byte after
  // a COMPLETE preamble still counts, or the beat could never tell a working seat from a dead one.
  expect(reviewSeatOutput(PREAMBLE + "X", "test-nonce")).toBe("X");
});

// RULING-229-15: the FOURTH partial-capture edge in reviewSeatOutput. Hand-picked shapes prove only
// the positions someone thought of; this corpus sweeps EVERY read position of every preamble shape a
// pane can return — with and without the dispatch echo and START row, bare and line-terminated —
// and asserts zero seat bytes inside the preamble and the exact seat byte count once seat text follows.
test("test: every read position inside the harness preamble — dispatch echo, START row, banner, identity line — measures zero seat-authored bytes, and every position after it measures exactly the seat's own bytes up to the exit trailer, so a capture cut inside the identity line or the START row that counts the preamble fails", () => {
  const rawFixture = repainted(readFileSync(new URL("../fixtures/reviews/review-raw-T5-1788307566802.txt", import.meta.url), "utf8"));
  const [exitRow, promptRow] = rawFixture.split("\n").slice(23, 25) as [string, string]; // lines 24–25 verbatim
  const nonce = /^TICKMARKR_EXIT_([0-9a-f]+):0$/.exec(exitRow)![1]!;
  expect(promptRow).toContain("➜");
  const echo = PREAMBLE.split("\n")[0]! + "\n";
  const start = "TICKMARKR_START_f1b35ee3-a90c-48be-bba5-11b041313ebd\n";
  const identity = "review · T2 · attempt 0 · run-x\n";
  const seat = `{"nonce": "${nonce}", "approve": true, "findings": [], "comments": []}\n`;
  const postlude = `${exitRow}\n${promptRow}\n`;
  const shapes: Record<string, { preamble: string; seat: string; postlude: string }> = {
    "banner + identity": { preamble: PLAIN_BANNER + "\n" + identity, seat: "", postlude: "" },
    "START + banner + identity": { preamble: start + PLAIN_BANNER + "\n" + identity, seat: "", postlude: "" },
    "echo + START + banner + identity": { preamble: echo + start + PLAIN_BANNER + "\n" + identity, seat: "", postlude: "" },
    "START + banner + identity + seat + trailer + prompt": { preamble: start + PLAIN_BANNER + "\n" + identity, seat, postlude },
    "headless, no banner": { preamble: "", seat, postlude: "" },
  };
  const swept: Record<string, number> = {};
  const wrong: string[] = [];
  for (const [name, { preamble, seat: seatText, postlude: post }] of Object.entries(shapes)) {
    const full = preamble + seatText + post;
    swept[name] = full.length;
    for (let n = 1; n <= full.length; n++) {
      const capture = full.slice(0, n);
      // A trailer row is complete once its exit code lands; until then it is the capture's last row and
      // counts as bytes (RULING-229-15 add.1: a last row "T" is the seat's byte, not the harness's).
      const trailerDone = preamble.length + seatText.length + exitRow.length;
      const expected = n <= preamble.length ? ""
        : n < trailerDone ? full.slice(preamble.length, n)
        : seatText.replace(/\n$/, ""); // the whole trailer row and the prompt after it
      // A pane read is line-terminated, so every position also arrives with its own newline.
      const terminated = capture.endsWith("\n") ? capture : capture + "\n";
      const expectedTerminated = expected === "" || n >= trailerDone ? expected
        : (capture.endsWith("\n") ? expected : expected + "\n");
      for (const [c, e] of [[capture, expected], [terminated, expectedTerminated]] as const) {
        const got = reviewSeatOutput(c, nonce);
        if (got !== e) wrong.push(`${name} @${n}: ${JSON.stringify(c.slice(-40))} → ${JSON.stringify(got)} expected ${JSON.stringify(e)}`);
      }
    }
  }
  expect(wrong).toEqual([]);
  // RULING-229-15 add.1: seat text that starts with a harness-looking byte, or that MENTIONS a marker
  // mid-prose, is seat text — every complete row counts unless it EQUALS a harness row. Exact bytes,
  // after each pane preamble and headless.
  // (A lone "T" as the capture's only row is the one ambiguous byte — a prefix of the START row — and
  // stays harness by the last-row rule; every longer "T…" row counts.)
  const seatTexts = [
    "The diff is sound.\n",
    "TICKMARKR is the harness name.\nSecond row.\n",
    "export default is unchanged.\n",
    "review the hunk at llm.ts:254.\n",
    "review\n",
    `{"nonce": "${nonce}", "approve": false}\n`,
    "▗▄ a glyph the seat quoted\n",
    "The marker TICKMARKR_START_deadbeef is printed by the harness, and TICKMARKR_PANE_IDENTITY= too.\n",
    "TICKMARKR_START_ alone mentioned mid-prose\nnext row\n",
  ];
  const seatWrong: string[] = [];
  for (const [name, { preamble }] of Object.entries(shapes)) {
    for (const text of seatTexts) {
      for (const capture of [preamble + text, preamble + text.replace(/\n$/, "") + "\n"]) {
        const got = reviewSeatOutput(capture, nonce);
        const want = capture.slice(preamble.length);
        if (got !== want) seatWrong.push(`${name} + ${JSON.stringify(text)} → ${JSON.stringify(got)}`);
      }
    }
  }
  expect(seatWrong).toEqual([]);
  // A headless/no-banner capture that is ONLY seat text starting with "T" counts in full.
  expect(reviewSeatOutput("The reviewer's first row\n", nonce)).toBe("The reviewer's first row\n");
  expect(Buffer.byteLength(reviewSeatOutput("The reviewer's first row\n", nonce))).toBe(25);
  // Every shape swept end to end: the corpus is the whole capture, never a hand-picked slice of it.
  for (const [name, { preamble, seat: seatText, postlude: post }] of Object.entries(shapes)) {
    expect(swept[name], name).toBe(preamble.length + seatText.length + post.length);
  }

  // RULING-229-15 add.2: stop modelling the preamble by hand — every REAL raw pane fixture is the
  // corpus. Each file verbatim, every read position from byte 1 through its identity row must
  // measure 0 (the prompt-prefixed dispatch re-echo rows included), and every position after it the
  // exact seat bytes up to the trailer; bare and line-terminated.
  const fixturesDir = new URL("../fixtures/reviews/", import.meta.url);
  const fixtures = readdirSync(fixturesDir).filter((f) => f.startsWith("review-raw-") && f.endsWith(".txt"));
  expect(fixtures.length).toBeGreaterThan(0);
  const fixtureWrong: string[] = [];
  const fixtureSwept: Record<string, number> = {};
  for (const file of fixtures) {
    const raw = repainted(readFileSync(new URL(file, fixturesDir), "utf8"));
    const rows = raw.split("\n");
    const identityRow = rows.findIndex((r, i) => i > 0 && rows.slice(0, i).some((b) => b.includes(COPY))
      && /^(?:review\s*·|tickmarkr(?::|$))/.test(r.trim()));
    expect(identityRow, file).toBeGreaterThan(0);
    const preambleEnd = rows.slice(0, identityRow + 1).join("\n").length + 1;
    const exitIdx = rows.findIndex((r) => /^TICKMARKR_EXIT_[0-9a-f]+:\d+/.test(r));
    const fixtureNonce = /^TICKMARKR_EXIT_([0-9a-f]+):/.exec(rows[exitIdx]!)![1]!;
    const trailerStart = rows.slice(0, exitIdx).join("\n").length + 1;
    const trailerDone = trailerStart + `TICKMARKR_EXIT_${fixtureNonce}:0`.length;
    // Only the row shapes the sweep is about are asserted byte-exact here; the fixture's seat text is
    // sliced at every position too so a row of it that resembled a harness row would surface.
    for (let n = 1; n <= raw.length; n++) {
      const capture = raw.slice(0, n);
      const expected = n <= preambleEnd ? "" : n < trailerDone ? raw.slice(preambleEnd, n) : raw.slice(preambleEnd, trailerStart - 1);
      const terminated = capture.endsWith("\n") ? capture : capture + "\n";
      const expectedTerminated = expected === "" || n >= trailerDone ? expected : (capture.endsWith("\n") ? expected : expected + "\n");
      for (const [c, e] of [[capture, expected], [terminated, expectedTerminated]] as const) {
        const got = reviewSeatOutput(c, fixtureNonce);
        if (got !== e) fixtureWrong.push(`${file} @${n} (row ${c.slice(0, n).split("\n").length}): ${JSON.stringify(c.slice(-30))} → ${got.length} bytes, expected ${e.length}`);
      }
    }
    fixtureSwept[file] = raw.length;
  }
  expect(fixtureWrong.slice(0, 20)).toEqual([]);
  // The material's own cuts: the third row (prompt-prefixed identity re-echo) at 1, 5, 20 and 60 chars.
  const fixture = repainted(readFileSync(new URL("../fixtures/reviews/review-raw-T5-1788307566802.txt", import.meta.url), "utf8"));
  const thirdRowStart = fixture.split("\n").slice(0, 2).join("\n").length + 1;
  expect(fixture.slice(thirdRowStart, thirdRowStart + 2)).toBe("➜ ");
  for (const cut of [1, 5, 20, 60]) {
    expect(reviewSeatOutput(fixture.slice(0, thirdRowStart + cut), nonce), `cut ${cut}`).toBe("");
    expect(reviewSeatOutput(fixture.slice(0, thirdRowStart + cut) + "\n", nonce), `cut ${cut} terminated`).toBe("");
  }
  // Seat prose that begins with the prompt glyph but is NOT followed by a harness opener still counts.
  expect(reviewSeatOutput("➜  the arrow the seat typed is prose\nmore\n", nonce)).toBe("➜  the arrow the seat typed is prose\nmore\n");
  // RULING-229-15 add.3: an opener MENTIONED mid-prose and a non-prompt glyph lead are the seat's bytes
  // in full, headless and after every pane preamble; a bare or prompt-prefixed PARTIAL opener stays 0.
  const seatOwn = [
    "The shell printed export HERDR_WORKSPACE_ID=value\n",
    "✅ approved\n",
    "✔ done\n",
    "— note\n",
    "see printf '%s%s\\n' 'TICKMARKR_START_' in the log\n",
  ];
  const ownWrong: string[] = [];
  for (const text of seatOwn) {
    for (const [name, { preamble }] of Object.entries(shapes)) {
      for (const capture of [preamble + text, preamble + text.replace(/\n$/, "")]) {
        const got = reviewSeatOutput(capture, nonce);
        if (got !== capture.slice(preamble.length)) ownWrong.push(`${name} + ${JSON.stringify(text)} → ${JSON.stringify(got)}`);
      }
    }
  }
  expect(ownWrong).toEqual([]);
  expect(Buffer.byteLength(reviewSeatOutput("✅ approved\n", nonce))).toBe(Buffer.byteLength("✅ approved\n"));
  for (const partial of ["➜  tkr export HERDR_WORK", "export HERDR_WORK", "➜  tkr git:(main) printf '%s%s\\n' 'TICKMARKR_ST"]) {
    expect(reviewSeatOutput(partial, nonce), partial).toBe("");
    expect(reviewSeatOutput(partial + "\n", nonce), `${partial} terminated`).toBe("");
  }
  expect(Object.values(fixtureSwept).every((n) => n > 1000)).toBe(true);

  // RULING-229-15 add.4: the prompted dispatch-echo row is ONE grammar. GENERATE its full first rows —
  // every prompt shape × both dispatch rows — and sweep EVERY prefix, bare and line-terminated: each is
  // a partial paint of a harness row and measures 0. A cut inside the git segment ("➜  repo g",
  // "➜  repo git:") is the class the sole real fixture could not show, its rows carrying no git segment.
  const identityExportRow = PREAMBLE.split("\n")[0]!;
  const startPrintfRow = "printf '%s%s\\n' 'TICKMARKR_START_' 'f1b35ee3-a90c-48be-bba5-11b041313ebd' > '/tmp/tickmarkr-dispatch-f1b35ee3.ack' || exit 1; printf '%s%s\\n' 'TICKMARKR_START_' 'f1b35ee3-a90c-48be-bba5-11b041313ebd'; bash '/tmp/tickmarkr-llm-x/dispatch.sh'";
  // Every glyph of the closed set, bare and with a git segment, plus the unprompted row.
  const prompts = ["", ...PROMPT_GLYPHS.flatMap((g) => [`${g}  repo `, `${g} repo git:(fix/x) `])];
  const promptedWrong: string[] = [];
  let promptedSwept = 0;
  for (const prompt of prompts) {
    for (const echoRow of [identityExportRow, startPrintfRow]) {
      const row = prompt + echoRow;
      for (let n = 1; n <= row.length; n++) {
        for (const capture of [row.slice(0, n), row.slice(0, n) + "\n"]) {
          promptedSwept++;
          const got = reviewSeatOutput(capture, nonce);
          if (got !== "") promptedWrong.push(`${JSON.stringify(capture)} → ${got.length} bytes`);
        }
      }
    }
  }
  expect(promptedWrong.slice(0, 20)).toEqual([]);
  expect(promptedSwept).toBe(prompts.reduce((sum, p) => sum + 2 * (2 * p.length + identityExportRow.length + startPrintfRow.length), 0));
  // Seat rows that begin like the git segment but sit outside the grammar count in full, headless.
  for (const own of ["git status shows clean\n", "g\n", "git:(main) is my branch\n", "gi\n", "git:\n"]) {
    expect(reviewSeatOutput(own, nonce), own).toBe(own);
  }
});

test("terminal output after the exit trailer is not counted as reviewer output", () => {
  const raw = repainted(readFileSync(new URL("../fixtures/reviews/review-raw-T5-1788307566802.txt", import.meta.url), "utf8"));
  const nonce = /TICKMARKR_EXIT_([0-9a-f]+):/.exec(raw)![1]!;
  const response = raw.indexOf("```json\n", raw.indexOf(COPY));
  const trailer = raw.indexOf(`TICKMARKR_EXIT_${nonce}:`, response);
  const silentCapture = raw.slice(0, response) + raw.slice(trailer);

  expect(silentCapture.slice(silentCapture.indexOf(`TICKMARKR_EXIT_${nonce}:`))).toContain("\n➜");
  expect(reviewSeatOutput(silentCapture, nonce)).toBe("");
  expect(Buffer.byteLength(reviewSeatOutput(silentCapture, nonce))).toBe(0);
});

test("a capture before the banner identity finishes cannot buy a silent review its full ceiling", async () => {
  for (const initial of MID_PAINT) {
    const { row, pane } = await clockedReview(PREAMBLE, 900_000, undefined, initial);
    expect(row.meta).toMatchObject({ cause: "launch-never-started", seatAuthoredBytes: 0 });
    expect(pane.elapsed).toBe(REVIEW_FIRST_LIVENESS_MS);
  }
});

test("a seat with no bytes of its own is re-routed at the beat whatever the dispatch tree's CPU says", async () => {
  const busy = await clockedReview(PREAMBLE, 900_000, undefined, undefined, busyTree);
  expect(busy.row.meta).toMatchObject({ cause: "launch-never-started", seatAuthoredBytes: 0 });
  expect(busy.pane.elapsed).toBe(REVIEW_FIRST_LIVENESS_MS);
  // Unmeasurable CPU evidence is not a hold-open signal either.
  const unmeasured = await clockedReview(PREAMBLE, 900_000, undefined, undefined,
    () => ({ async start() {}, async stop() {}, read: () => ({ cpu: undefined, gaps: 1 }) }));
  expect(unmeasured.row.meta?.cause).toBe("launch-never-started");
  expect(unmeasured.pane.elapsed).toBe(REVIEW_FIRST_LIVENESS_MS);
});

test("a silent review whose ceiling coincides with first liveness is a silent ceiling kill", async () => {
  const { row, pane } = await clockedReview(PREAMBLE, REVIEW_FIRST_LIVENESS_MS);
  expect(row.meta).toMatchObject({ cause: "silent", seatAuthoredBytes: 0, timeoutMs: REVIEW_FIRST_LIVENESS_MS });
  expect(row.meta?.unparseable).toBeUndefined();
  expect(pane.elapsed).toBe(REVIEW_FIRST_LIVENESS_MS);
  expect(pane.closed).toBe(1);
});

test("test: a pane review seat whose capture holds only the harness preamble through the pane-identity line is re-routed at the first-liveness beat with cause launch-never-started and seat-authored bytes 0 while a seat that has emitted its own bytes at the silence floor by that beat runs on to its ceiling, so a seat whose preamble bytes are counted as output and runs 900 s before re-routing fails", async () => {
  const silent = await clockedReview(PREAMBLE, 900_000);
  expect(silent.row.meta).toMatchObject({ cause: "launch-never-started", seatAuthoredBytes: 0, infra: true });
  expect(silent.row.meta?.unparseable).toBeUndefined();
  expect(silent.pane.elapsed).toBe(REVIEW_FIRST_LIVENESS_MS);
  expect(silent.pane.closed).toBe(1);
  const { repo, base } = repoWithCommit();
  const pane = new ReplacementPane(PREAMBLE);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => 1_800_000_000_000 + pane.elapsed);
  const events: GateEvent[] = [];
  setGateCpuAccountantFactoryForTests(() => flatTree());
  try {
    const replacement = Object.assign(reviewer(), { id: "replacement", vendor: "replacement-vendor" });
    const round = await runGates({ ...task, gates: ["review"] }, {
      worktree: repo, baseRef: base, author, channels: [...channels,
        { adapter: "replacement", vendor: "replacement-vendor", model: "replacement-1", tier: "frontier", channel: "api" }],
      adapters: [reviewer(), replacement], cfg: DEFAULT_CONFIG, commands: {},
      baseline: await captureBaseline(repo, {}), result: { ok: true, summary: "work", raw: "", deviations: [] },
      via: via(pane), onGate: (event) => { events.push(event); },
    });
    expect(pane.seats).toBe(2);
    expect(pane.elapsed).toBe(REVIEW_FIRST_LIVENESS_MS);
    expect(round.results.find((row) => row.gate === "review")).toMatchObject({ pass: true,
      meta: { reviewRetry: { flaked: "fake:fake-2", retried: "replacement:replacement-1" } } });
    expect(events.find((event) => event.phase === "note" && event.name === "review-no-verdict"))
      .toMatchObject({ payload: { cause: "launch-never-started", seatAuthoredBytes: 0 } });
  } finally {
    clock.mockRestore();
    resetGateCpuAccountantFactoryForTests();
  }
  // Preamble bytes counted as output is the criterion's named failure, and the initial read is where
  // it enters: a banner still painting has no tagline and no identity line to strip against.
  for (const initial of MID_PAINT) {
    const partial = await clockedReview(PREAMBLE, 900_000, undefined, initial);
    expect(partial.row.meta).toMatchObject({ cause: "launch-never-started", seatAuthoredBytes: 0, infra: true });
    expect(partial.pane.elapsed).toBe(REVIEW_FIRST_LIVENESS_MS);
  }
  // OBS-1039 (v2.5.6 T4): the beat now demands REVIEW_SILENT_BYTE_FLOOR seat-authored bytes, not one —
  // a seat at the floor keeps its ceiling; one byte (or ten) is `silent` and re-routed at the beat.
  for (const own of ["x".repeat(REVIEW_SILENT_BYTE_FLOOR), " " + "x".repeat(REVIEW_SILENT_BYTE_FLOOR)]) {
    const producing = await clockedReview(PREAMBLE + own, 900_000);
    expect(producing.row.meta).toMatchObject({ cause: "timeout", seatAuthoredBytes: own.length });
    expect(producing.pane.elapsed).toBe(900_000);
    expect(producing.pane.closed).toBe(1);
  }
  for (const byte of ["x", " "]) {
    const silent = await clockedReview(PREAMBLE + byte, 900_000);
    expect(silent.row.meta).toMatchObject({ cause: "silent", seatAuthoredBytes: 1, infra: true });
    expect(silent.pane.elapsed).toBe(REVIEW_FIRST_LIVENESS_MS);
  }
  // A seat whose own first byte lands mid-paint still owns its ceiling: the boundary excludes the
  // preamble, it does not swallow the response that follows it.
  const early = await clockedReview(PREAMBLE + "I am inspecting the diff for correctness, security and acceptance gaps before I write a verdict", 900_000, undefined, MID_PAINT[1]);
  expect(early.row.meta).toMatchObject({ cause: "timeout" });
  expect(early.pane.elapsed).toBe(900_000);
});

test("test: a reviewer killed at the ceiling after emitting prose is recorded cause truncated and one killed with no seat-authored bytes cause silent, each with its raw and the review brief persisted under the run dir and neither carrying unparseable, while a malformed nonce-bound verdict still carries unparseable, so a ceiling kill recorded as unparseable output fails", async () => {
  const artifacts = mkdtempSync(join(tmpdir(), "tickmarkr-review-artifacts-"));
  for (const [text, cause] of [[PREAMBLE + "I am inspecting the implementation", "timeout"], [PREAMBLE, "silent"]]) {
    // A ceiling shorter than the first beat covers the silent ceiling-kill path.
    const { row } = await clockedReview(text!, 10_000, artifacts);
    expect(row.meta?.cause).toBe(cause);
    expect(row.meta?.unparseable).toBeUndefined();
    expect(row.meta?.infra).toBe(true);
    expect(String(row.meta?.rawPath).startsWith(artifacts + "/")).toBe(true);
    expect(readFileSync(String(row.meta?.rawPath), "utf8")).toBe(text);
    expect(String(row.meta?.briefPath).startsWith(artifacts + "/")).toBe(true);
    expect(readFileSync(String(row.meta?.briefPath), "utf8")).toContain("## Acceptance criteria");
  }
  const { repo, base } = repoWithCommit();
  const malformed = await reviewGate(task, repo, base, author, channels, [reviewer()], DEFAULT_CONFIG,
    via(new VerdictPane((nonce) => `{"nonce":"${nonce}","approve":true, broken\nTICKMARKR_EXIT_${nonce}:0`)));
  expect(malformed.meta).toMatchObject({ cause: "malformed-verdict", unparseable: true });
  expect(malformed.meta?.infra).toBeUndefined();
});

test("test: a headless review seat whose only output is whitespace counts zero seat-authored bytes and is classified silent, while one non-whitespace byte counts one, so a lone newline that escapes demotion fails", async () => {
  class CommandReviewer extends FakeAdapter {
    constructor(scriptPath: string, private readonly cmd: string) { super(scriptPath); }
    override headlessCommand(): string { return this.cmd; }
  }
  const { repo, base } = repoWithCommit();
  const script = join(mkdtempSync(join(tmpdir(), "tickmarkr-headless-bytes-")), "script.json");
  writeFileSync(script, JSON.stringify({ tasks: {} }));

  // The timeout below is a budget for the slowest runner (spawning bash -l on a loaded host
  // takes >25 ms; the process must overrun the ceiling after emitting its initial byte).
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.review.timeoutMs = 300;

  // 1. Whitespace only (newline):
  const whitespace = new CommandReviewer(script, "printf '\\n'; sleep 1");
  const demotedWhitespace = new Set<string>();
  const whitespaceRow = await reviewGate(task, repo, base, author, channels, [whitespace], cfg,
    undefined, undefined, undefined, undefined, demotedWhitespace);
  expect(whitespaceRow.meta).toMatchObject({ cause: "silent", seatAuthoredBytes: 0 });

  const events: GateEvent[] = [];
  const demotedSet = new Set<string>();
  await runGates({ ...task, gates: ["review"] }, {
    worktree: repo, baseRef: base, author, channels,
    adapters: [whitespace], cfg, commands: {},
    baseline: await captureBaseline(repo, {}),
    result: { ok: true, summary: "work", raw: "", deviations: [] },
    demotedReviewers: demotedSet,
    onGate: (e) => { events.push(e); },
  });
  expect(demotedSet.has("fake:fake-2")).toBe(true);
  expect(events.some((e) => e.phase === "note" && e.name === "review-pool-demotion")).toBe(true);

  // 2. One non-whitespace byte:
  const nonWhitespace = new CommandReviewer(script, "printf 'x'; sleep 1");
  const demotedNonWhitespace = new Set<string>();
  const nonWhitespaceRow = await reviewGate(task, repo, base, author, channels, [nonWhitespace], cfg,
    undefined, undefined, undefined, undefined, demotedNonWhitespace);
  expect(nonWhitespaceRow.meta).toMatchObject({ cause: "timeout", seatAuthoredBytes: 1 });

  const nonWhitespaceEvents: GateEvent[] = [];
  const nonWhitespaceDemotedSet = new Set<string>();
  await runGates({ ...task, gates: ["review"] }, {
    worktree: repo, baseRef: base, author, channels,
    adapters: [nonWhitespace], cfg, commands: {},
    baseline: await captureBaseline(repo, {}),
    result: { ok: true, summary: "work", raw: "", deviations: [] },
    demotedReviewers: nonWhitespaceDemotedSet,
    onGate: (e) => { nonWhitespaceEvents.push(e); },
  });
  expect(nonWhitespaceDemotedSet.has("fake:fake-2")).toBe(false);
  expect(nonWhitespaceEvents.some((e) => e.phase === "note" && e.name === "review-pool-demotion")).toBe(false);
});

test("test: a judge pane that times out under keep stays open while a review seat that times out is closed, so a timed-out judge pane closed under keep fails", async () => {
  const nonce = "12345678";
  const judgePrompt = `TICKMARKR-JUDGE\n${verdictNonceLine(nonce)}`;
  const reviewPrompt = `TICKMARKR-REVIEW\n${verdictNonceLine(nonce)}`;

  const judgePane = new ClockedPane(PREAMBLE);
  const judgeOrigin = Date.now();
  const judgeClock = vi.spyOn(Date, "now").mockImplementation(() => judgeOrigin + judgePane.elapsed);
  try {
    await runLlmDetailed(
      reviewer(), "fake-1", judgePrompt, process.cwd(),
      { driver: judgePane, name: "judge", label: "JUDGE", keep: true },
      100,
    );
  } finally {
    judgeClock.mockRestore();
  }
  expect(judgePane.elapsed).toBeGreaterThanOrEqual(100);
  expect(judgePane.closed).toBe(0);

  const reviewPane = new ClockedPane(PREAMBLE);
  const reviewOrigin = Date.now();
  const reviewClock = vi.spyOn(Date, "now").mockImplementation(() => reviewOrigin + reviewPane.elapsed);
  try {
    await runLlmDetailed(
      reviewer(), "fake-1", reviewPrompt, process.cwd(),
      { driver: reviewPane, name: "review", label: "REVIEW", keep: true },
      100,
    );
  } finally {
    reviewClock.mockRestore();
  }
  expect(reviewPane.elapsed).toBeGreaterThanOrEqual(100);
  expect(reviewPane.closed).toBe(1);
});

// E1: a review seat whose Orca terminal never proved its checkout is a seat-launch failure like any
// other — cause seat-launch-failed, no verdict, infra — but it carries the typed launchCause from the
// driver through SeatLaunchError onto the row, where a different launch error (the Orca runtime not
// reachable) carries none. The cause is never replaced; the type rides beside it.
test("runGates preserves seat-launch-failed with checkout-proof-timeout through Orca and SeatLaunchError versus a different launch error and both remain no-verdict infra outcomes", async () => {
  const cfg = { ...DEFAULT_CONFIG, review: { ...DEFAULT_CONFIG.review, timeoutMs: 5_000 } };
  const orcaLaunch = async (fakeOpts: { reachable?: boolean }) => {
    const { repo: raw, base } = repoWithCommit();
    const repo = realpathSync(raw); // Orca compares canonical checkouts
    const clock = steppedTime();
    const fake = new FakeOrca({ trackedWorktrees: [repo], ...fakeOpts });
    const driver = new OrcaDriver({ exec: withheldProofExec(fake, clock), time: clock, launchingHandle: "term_launch" });
    // The raw error the gate row is built from: runLlm wraps the driver's failure, typed cause intact.
    const launchError = await runLlmDetailed(reviewer(), "fake-2", `TICKMARKR-REVIEW\n${verdictNonceLine("12345678")}`, repo,
      { driver, name: "review-cause", label: "REVIEW T1" }).then(() => undefined, (e: unknown) => e);
    const events: GateEvent[] = [];
    const { results } = await runGates({ ...task, gates: ["review"] }, {
      worktree: repo, baseRef: base, author, channels,
      adapters: [reviewer()], cfg, commands: {},
      baseline: await captureBaseline(repo, {}),
      result: { ok: true, summary: "work", raw: "", deviations: [] },
      via: via(driver),
      onGate: (e) => { events.push(e); },
    });
    const note = events.find((e) => e.phase === "note" && e.name === "review-no-verdict");
    return { launchError, review: results.find((r) => r.gate === "review")!, note, fake };
  };

  const timeout = await orcaLaunch({});
  expect(timeout.launchError).toBeInstanceOf(SeatLaunchError);
  expect((timeout.launchError as SeatLaunchError).launchCause).toBe("checkout-proof-timeout");
  expect((timeout.launchError as SeatLaunchError).message).toMatch(/does not prove checkout \S+ within 20000 ms \(its scrollback names no checkout\)/);
  expect(timeout.fake.countOf("close")).toBeGreaterThan(0); // the unproven seat terminal is closed

  const other = await orcaLaunch({ reachable: false });
  expect(other.launchError).toBeInstanceOf(SeatLaunchError);
  expect((other.launchError as SeatLaunchError).launchCause).toBeUndefined();
  expect(other.fake.countOf("create")).toBe(0); // it failed before any terminal existed

  for (const [name, r, launchCause] of [["timeout", timeout, "checkout-proof-timeout"], ["other", other, undefined]] as const) {
    // Fail-closed, no verdict, infra — never a rejection of the work, never a pass.
    expect(r.review.pass, name).toBe(false);
    expect(r.review.meta, name).toMatchObject({ cause: "seat-launch-failed", noVerdict: true, infra: true, classification: "infra", reviewer: "fake:fake-2" });
    expect(r.review.meta?.launchCause, name).toBe(launchCause);
    expect(r.review.meta?.findings, name).toBeUndefined();
    expect(r.review.details, name).toContain(launchCause ? "cause: seat-launch-failed; launchCause: checkout-proof-timeout)" : "cause: seat-launch-failed)");
    // The journaled no-verdict note carries the same typed cause for the daemon's strike accounting.
    expect(r.note?.phase === "note" && r.note.payload, name).toMatchObject({ cause: "seat-launch-failed", reviewer: "fake:fake-2" });
    expect(r.note?.phase === "note" ? r.note.payload.launchCause : "missing", name).toBe(launchCause);
  }
});
