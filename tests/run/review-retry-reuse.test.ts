import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { shq, type BillingChannel } from "../../src/adapters/types.js";
import { approve } from "../../src/cli/commands/approve.js";
import { extractPromptNonce } from "../../src/gates/llm.js";
import { runDaemon } from "../../src/run/daemon.js";
import { Journal, recordedReviewLimit, type JournalEvent } from "../../src/run/journal.js";
import { authedModels, COMMIT, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const initialLimit = 1000;
const raisedLimit = 4000;
const dates = ["2001-01-01T00:00:01Z", "2001-01-01T00:00:02Z", "2001-01-01T00:00:03Z"] as const;

class Reviewer extends FakeAdapter {
  calls = 0;
  constructor(scriptPath: string, public override id: string) {
    super(scriptPath);
    this.vendor = id;
  }

  override async probe() {
    return { installed: true, authed: true, version: "fixture", models: [this.id], modelAuth: authedModels([this.id]) };
  }

  override channels(): BillingChannel[] {
    return [{ adapter: this.id, model: this.id, vendor: this.vendor, channel: "api", tier: "frontier" }];
  }

  override headlessCommand(promptFile: string): string {
    this.calls++;
    const nonce = extractPromptNonce(readFileSync(promptFile, "utf8"));
    return `printf 'Inspecting the index fixture\\n'; sleep 2; printf '%s\\n' ${shq(JSON.stringify({ nonce, approve: true, findings: [] }))}`;
  }
}

function fixture(runId: string) {
  const trace = makeTestTempDir("review-retry-");
  const acceptance = join(trace, "acceptance");
  const builds = join(trace, "builds");
  const { repo, fake, scriptPath } = setupRepo([T("T1", {
    title: "Record the observatory index",
    goal: "Store the catalog entry for the transit instrument.",
    files: ["instrument.txt"],
    routingHints: { pin: { via: "fake", model: "fake-1" } },
    acceptance: [{ oracle: "command", command: `test "$(cat instrument.txt)" = transit && printf 'acceptance\\n' >> ${shq(acceptance)}` }],
  })], {
    tasks: { T1: [{ shell: `echo transit > instrument.txt && ${COMMIT} "index the transit instrument"`,
      result: { ok: true, summary: "Stored the instrument name" } }] },
  }, `concurrency: 1
gates: ${JSON.stringify({ build: `if [[ "$PWD" == *--T1 ]] && test -e instrument.txt; then printf 'build\\n' >> ${shq(builds)}; fi`, test: "true" })}
review: { required: true, complexityThreshold: 0, timeoutMs: ${initialLimit}, prefer: [index-reviewer, index-replacement] }
`);
  // Keep the fake worker's other model out of review so each timeout exhausts the eligible pool.
  fake.channels = () => [{ adapter: "fake", vendor: fake.vendor, model: "fake-1", channel: "sub", tier: "frontier" }];
  const reviewer = new Reviewer(scriptPath, "index-reviewer");
  const replacement = new Reviewer(scriptPath, "index-replacement");
  const config = join(repo, ".tickmarkr", "config.yaml");
  const journal = () => Journal.open(repo, runId);
  const recheck = () => approve([runId, "T1", "--recheck", "--gate", "review"], repo);
  const run = (options: Partial<Parameters<typeof runDaemon>[1]> = {}) =>
    runDaemon(repo, { runId, adapters: [fake, reviewer], reviewMedians: false, approvalWindowMs: 0, ...options });
  const raiseLimit = () => writeFileSync(config, readFileSync(config, "utf8").replace(`timeoutMs: ${initialLimit}`, `timeoutMs: ${raisedLimit}`));
  const count = (path: string) => readFileSync(path, "utf8").trim().split("\n").length;
  return { journal, run, recheck, raiseLimit, reviewer, replacement, fake,
    acceptanceRuns: () => count(acceptance), buildRuns: () => count(builds) };
}

const gateRows = (rows: JournalEvent[], gate: string) =>
  rows.filter(e => e.event === "gate-result" && e.taskId === "T1" && e.data.gate === gate);

afterEach(() => vi.unstubAllEnvs());

describe("recovering the observatory index review", () => {
  const scenario = async () => {
    const f = fixture("run-index-retry");
    vi.stubEnv("GIT_COMMITTER_DATE", dates[0]);
    let approval: Promise<string> | undefined;
    const live = await f.run({
      approvalWindowMs: 1000,
      narrate: (event) => {
        if (event.event !== "approval-window-start" || approval) return;
        // Force the rebuilt checkout to get a different object ID, even on a fast host.
        vi.stubEnv("GIT_COMMITTER_DATE", dates[1]);
        approval = f.recheck();
        void approval.catch(() => {});
      },
    });
    expect(live.human).toEqual(["T1"]);
    expect(approval).toBeDefined();
    await approval;
    const liveRows = f.journal().read();
    f.raiseLimit();
    await f.recheck();
    vi.stubEnv("GIT_COMMITTER_DATE", dates[2]);
    const resumed = await f.run({ resume: true, adapters: [f.fake, f.replacement] });
    expect(resumed.done).toEqual(["T1"]);
    return { f, liveRows, rows: f.journal().read() };
  };
  let state: Awaited<ReturnType<typeof scenario>>;

  beforeAll(async () => {
    try {
      state = await scenario();
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  test("test: a review retried after a timeout reuses the green acceptance of the same subject when the rebuilt worktree has a new head, on a live recheck and on a resume", () => {
    const { rows, liveRows } = state;
    const acceptance = gateRows(rows, "acceptance");
    const review = gateRows(rows, "review");
    expect(gateRows(liveRows, "acceptance")).toHaveLength(2);
    expect(liveRows.some(e => e.event === "run-resume")).toBe(false);
    expect(acceptance).toHaveLength(3);
    expect(new Set(acceptance.map(e => e.data.subjectHead)).size).toBe(3);
    for (const [i, row] of acceptance.entries()) {
      expect(row.data).toMatchObject({ pass: true, commit: acceptance[0]!.data.commit,
        tree: acceptance[0]!.data.tree, subjectBase: acceptance[0]!.data.subjectBase,
        subjectHead: review[i]!.data.subjectHead });
    }
    expect(acceptance.map(e => e.data.reused)).toEqual([undefined, true, true]);
  });

  test("test: two review timeouts a live recheck and a resume draw one acceptance run and end with a delivered review", () => {
    const { f, rows } = state;
    expect(f.acceptanceRuns()).toBe(1);
    expect(f.buildRuns()).toBe(3);
    expect([f.reviewer.calls, f.replacement.calls]).toEqual([2, 1]);
    expect(recordedReviewLimit(rows)).toEqual({ limitMs: raisedLimit, limitSource: "resume" });
    expect(gateRows(rows, "review").map(e => e.data)).toMatchObject([
      { noVerdict: true, cause: "timeout", timeoutMs: initialLimit, reviewer: "index-reviewer:index-reviewer" },
      { noVerdict: true, cause: "timeout", timeoutMs: initialLimit, reviewer: "index-reviewer:index-reviewer" },
      { pass: true, reviewer: "index-replacement:index-replacement" },
    ]);
    expect(rows.filter(e => e.taskId === "T1" && e.event === "task-human").map(e => e.data.kind)).toEqual(["infra", "infra"]);
  });

  test("test: a review without a verdict runs again and is never filled in from another gate", () => {
    const { rows } = state;
    expect(rows.filter(e => e.taskId === "T1" && e.event === "gate-reused-verdict" && e.data.gate === "review")).toEqual([]);
    const reviews = gateRows(rows, "review");
    expect(reviews.map(e => e.data.pass)).toEqual([undefined, undefined, true]);
    expect(reviews.map(e => e.data.reused)).toEqual([undefined, undefined, undefined]);
    expect(reviews.slice(0, 2).map(e => e.data.skipped)).toEqual([true, true]);
    expect(rows.filter(e => e.taskId === "T1" && e.event === "phase-start" && e.data.gate === "acceptance")).toHaveLength(1);
  });

  test("test: a verdict reused a second time still names the head, attempt and time of the round that measured it", () => {
    const { rows } = state;
    const [source, ...copies] = gateRows(rows, "acceptance");
    const notes = rows.filter(e => e.taskId === "T1" && e.event === "gate-reused-verdict" && e.data.gate === "acceptance");
    expect(copies).toHaveLength(2);
    expect(notes).toHaveLength(2);
    for (const [i, row] of copies.entries()) {
      const origin = { sourceHead: source!.data.subjectHead, sourceAttempt: source!.data.attempt, sourceTs: source!.ts };
      expect(row.data).toMatchObject(origin);
      expect(notes[i]!.data).toMatchObject({ ...origin, subjectHead: row.data.subjectHead });
    }
  });
});

test("test: a recheck of a review park with an unchanged head reuses its green acceptance, and a row that records no task base is never reused", async () => {
  for (const hasBase of [true, false]) {
    const f = fixture(`run-index-legacy-${hasBase}`);
    vi.stubEnv("GIT_COMMITTER_DATE", dates[0]);
    expect((await f.run()).human).toEqual(["T1"]);
    const journal = f.journal();
    const rows = journal.read();
    const [source] = gateRows(rows, "acceptance");
    expect(source!.data.subjectBase).toBeTruthy();
    if (!hasBase) {
      delete source!.data.subjectBase;
      writeFileSync(journal.journalPath, rows.map(e => JSON.stringify(e)).join("\n") + "\n");
    }
    f.raiseLimit();
    await f.recheck();
    expect((await f.run({ resume: true, adapters: [f.fake, f.replacement] })).done).toEqual(["T1"]);
    const [original, retry] = gateRows(journal.read(), "acceptance");
    expect(retry!.data.subjectHead).toBe(original!.data.subjectHead);
    expect(retry!.data.reused).toBe(hasBase ? true : undefined);
    expect(f.acceptanceRuns()).toBe(hasBase ? 1 : 2);
  }
}, 60_000);

test("an interrupted round validates the recorded acceptance inputs before skipping its judge", async () => {
  for (const hasBase of [true, false]) {
    const f = fixture(`run-index-interrupted-${hasBase}`);
    vi.stubEnv("GIT_COMMITTER_DATE", dates[0]);
    expect((await f.run()).human).toEqual(["T1"]);
    const journal = f.journal();
    const rows = journal.read();
    const [source] = gateRows(rows, "acceptance");
    const [review] = gateRows(rows, "review");
    const cut = rows.indexOf(review!);
    expect(rows.indexOf(source!)).toBeLessThan(cut);
    if (!hasBase) delete source!.data.subjectBase;
    writeFileSync(journal.journalPath, rows.slice(0, cut).map(e => JSON.stringify(e)).join("\n") + "\n");

    f.raiseLimit();
    vi.stubEnv("GIT_COMMITTER_DATE", dates[1]);
    expect((await f.run({ resume: true, adapters: [f.fake, f.replacement] })).done).toEqual(["T1"]);
    const [original, resumed] = gateRows(journal.read(), "acceptance");
    expect(resumed!.data.subjectHead).not.toBe(original!.data.subjectHead);
    expect(resumed!.data.reused).toBe(hasBase ? true : undefined);
    expect(f.acceptanceRuns()).toBe(hasBase ? 1 : 2);
    expect(gateRows(journal.read(), "review").map(e => e.data.pass)).toEqual([true]);
  }
}, 60_000);
