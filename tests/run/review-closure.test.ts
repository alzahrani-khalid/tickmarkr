import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { Assignment } from "../../src/adapters/types.js";
import { fetchTaskDiff, reviewGate } from "../../src/gates/review.js";
import { GATE_NAMES, validateGraph } from "../../src/graph/schema.js";
import { makeRepo } from "../helpers/tmprepo.js";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { shq, type BillingChannel } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG, DEFAULT_DIFF_CAP } from "../../src/config/config.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { extractPromptNonce } from "../../src/gates/llm.js";
import { loadGraph } from "../../src/graph/graph.js";
import { runDaemon } from "../../src/run/daemon.js";
import { Journal, outstandingReviewFindings, physicalLine } from "../../src/run/journal.js";
import { authedModels, COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const A = "seat-a:seat-a";
const B = "seat-b:seat-b";
const original = "original.txt:1 — wrong boundary for the original check";
const late = "original.txt:1 — unchanged branch still drops valid input";
const result = { ok: true, summary: "work committed" };
const files = ["original.txt", "repair.txt"];
const git = (repo: string, ...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

class Reviewer extends FakeAdapter {
  readonly prompts: string[] = [];

  constructor(path: string, public override id: string, vendor: string, private lateFinding = false) {
    super(path);
    this.vendor = vendor;
  }

  override async probe() {
    return { installed: true, authed: true, version: "fake", models: [this.id], modelAuth: authedModels([this.id]) };
  }

  override channels(): BillingChannel[] {
    return [{ adapter: this.id, model: this.id, vendor: this.vendor, channel: "api", tier: "frontier" }];
  }

  override headlessCommand(file: string) {
    const prompt = readFileSync(file, "utf8");
    this.prompts.push(prompt);
    const resolved = [...prompt.matchAll(/^Fingerprint: (.+)$/gm)].map((m) => m[1]);
    const note = this.id === "seat-a" && !resolved.length ? original : this.lateFinding ? late : undefined;
    const findings = note ? [{ severity: "material", note }] : [];
    return `printf '%s\\n' ${shq(JSON.stringify({ nonce: extractPromptNonce(prompt), resolved, reraised: [], findings }))}`;
  }
}

function fixture(options: { cap?: number; lateFinding?: boolean; reroute?: boolean; judgeRed?: boolean; context?: string; outsideBytes?: number } = {}) {
  const outside = options.outsideBytes ? ` && printf '%0${options.outsideBytes}d\\n' 0 > outside.txt` : "";
  const first = `printf '%s\\n' ${shq(`original hunk ${"x".repeat(200)}`)} >> original.txt${outside} && ${COMMIT} original`;
  const repair = `printf '%s\\n' ${shq(`repair hunk ${"β".repeat(200)}`)} > repair.txt && ${COMMIT} repair`;
  const steps = options.reroute ? [
    { shell: first, result },
    { shell: "echo 'usage limit reached for this model'; exit 1" },
    { shell: repair, result },
  ] : [{ shell: `if grep -qs '^original hunk' original.txt; then ${repair}; else ${first}; fi`, result }];
  const made = setupRepo([T("T1", { files,
    acceptance: options.judgeRed ? ["done"] : [{ oracle: "command", command: "true" }] })], {
    tasks: { T1: steps },
    ...(options.judgeRed ? { judge: [{ pass: false, criteria: [{ criterion: "c1", met: false, reason: "judge found missing behavior" }] },
      { pass: true, criteria: [{ criterion: "c1", met: true, reason: "repaired behavior", evidence: { path: "repair.txt", line: 1 } }] }] } : {}),
  }, `review: { prefer: [seat-a, seat-b] }
visibility: { llm: pane }
routing: { deny: { workers: { adapters: [seat-a, seat-b] } } }
gates: { test: "test -e .git"${options.cap === undefined ? "" : `, diffCap: ${options.cap}`} }
${options.outsideBytes ? "scope: { allowDeviations: [outside.txt] }" : ""}
`);
  if (options.context) {
    writeFileSync(join(made.repo, "original.txt"), options.context);
    git(made.repo, "config", "diff.context", "3");
    git(made.repo, "add", "original.txt");
    git(made.repo, "commit", "--no-gpg-sign", "-m", "seed unchanged context");
  }
  if (options.judgeRed) {
    const configPath = join(made.repo, ".tickmarkr", "config.yaml");
    writeFileSync(configPath, readFileSync(configPath, "utf8")
      .replace("judge: { adapter: fake, model: fake-1 }", "judge: { adapter: fake, model: fake-2 }"));
  }
  const a = new Reviewer(made.scriptPath, "seat-a", options.reroute ? "fake-b" : "vendor-a", options.lateFinding);
  const b = new Reviewer(made.scriptPath, "seat-b", "vendor-b");
  if (options.judgeRed) {
    const channels = a.channels.bind(a);
    const command = a.headlessCommand.bind(a);
    let prefer: string[] | undefined;
    a.channels = (cfg?: typeof DEFAULT_CONFIG) => {
      prefer = cfg?.review.prefer ?? prefer;
      return channels();
    };
    a.headlessCommand = (file) => {
      const reply = command(file);
      // A has already picked up the original diff. Prefer B for the ordinary repair round.
      prefer?.splice(0, prefer.length, B, A);
      return reply;
    };
  }
  const runId = "run-review-closure";
  const journal = () => Journal.open(made.repo, runId);
  const run = (overrides: Parameters<typeof runDaemon>[1] = {}) =>
    runDaemon(made.repo, { adapters: [new FakeAdapter(made.scriptPath), a, b], runId, reviewMedians: false, ...overrides });
  return { a, b, run, journal, repo: made.repo };
}

function picks(journal: Journal) {
  return journal.read().filter((row) => row.event === "review-closure-pick").map((row) => row.data);
}

function closureDiffSizes(f: ReturnType<typeof fixture>) {
  const rows = f.journal().read();
  const firstReview = rows.find((row) => row.event === "gate-result" && row.data.gate === "review" && row.data.pass === false)!;
  const merge = rows.find((row) => row.event === "merge")!;
  // These fixtures contain only ordinary text additions, which require no artifact summarization.
  const size = (from: unknown, context: number, paths: string[] = []) => Buffer.byteLength(
    git(f.repo, "diff", "--full-index", `-U${context}`, `${from}..${merge.data.commit}`, "--", ...paths),
  );
  return {
    full: size(merge.data.from, 0, files),
    incremental: size(firstReview.data.reviewedCommit, 0, files),
    withContext: size(merge.data.from, 3, files),
  };
}

class StopAfterFunding extends SubprocessDriver {
  override async slot(cwd: string, name: string) {
    if (name.startsWith("T1-worker-fake-a1-")) throw new Error("simulated stop after repair funding");
    return super.slot(cwd, name);
  }
}

test("test: a review repair round goes back to the seat that raised its blocking findings with the open findings and both diffs, or takes the diff-cap outcome when they overflow", async () => {
  const f = fixture();
  expect((await f.run({ driver: new StopAfterFunding() })).failed).toEqual(["T1"]);
  const journal = f.journal();
  const rows = journal.read();
  const verdictIndex = rows.findIndex((row) => row.event === "gate-result" && row.data.gate === "review" && row.data.pass === false);
  const verdict = rows[verdictIndex]!;
  expect(f.a.prompts).toHaveLength(1);
  expect(rows.find((row) => row.event === "repair-attempt")?.data.reviewClosure).toMatchObject({
    reviewer: A, verdictLine: physicalLine(rows, verdictIndex), subject: verdict.data.commit,
    reviewedCommit: expect.stringMatching(/^[a-f0-9]{40}$/), findings: [expect.objectContaining({ note: original })],
  });
  expect((await f.run({ resume: true, retryFailed: true })).done).toEqual(["T1"]);
  expect(f.a.prompts).toHaveLength(2);
  expect(f.b.prompts).toHaveLength(0);
  expect(picks(journal).at(-1)).toMatchObject({ reviewer: A, closureReviewer: A, kept: true, verdictLine: physicalLine(rows, verdictIndex) });
  const prompt = f.a.prompts[1]!;
  expect(prompt).toContain(original);
  expect(prompt).toContain(`## Incremental diff since the reviewed commit (${verdict.data.reviewedCommit})`);
  const priorStart = prompt.indexOf("## Prior materials");
  const incrementalStart = prompt.indexOf("## Incremental diff", priorStart);
  const fullStart = prompt.indexOf("## Full base-to-head diff", incrementalStart);
  const incremental = prompt.slice(incrementalStart, fullStart);
  const full = prompt.slice(fullStart, prompt.indexOf("\n\nVERDICT_NONCE:", fullStart));
  expect(incremental).toContain("+repair hunk");
  expect(incremental).not.toContain("+original hunk");
  expect(full).toContain("+original hunk");
  expect(full).toContain("+repair hunk");

  // Each diff fits separately. Charging both zero-context measurements together trips the cap.
  const sizes = closureDiffSizes(f);
  const cap = sizes.full + sizes.incremental - 1;
  const overflow = fixture({ cap });
  expect((await overflow.run()).human).toEqual(["T1"]);
  expect(overflow.a.prompts).toHaveLength(1);
  expect(overflow.b.prompts).toHaveLength(0);
  const cappedRows = overflow.journal().read();
  expect(cappedRows.find((row) => row.event === "task-human")?.data).toMatchObject({
    kind: "diff-cap", reason: expect.stringContaining(`diff exceeds verifiable cap (${cap + 1} > ${cap})`),
  });
  expect(cappedRows.some((row) => row.event === "merge")).toBe(false);
}, 120_000);

test("closure reviews use the combined zero-context bytes when unchanged context would exceed the cap", async () => {
  // Both cases keep the changed lines small, with different distributions of UTF-8 context.
  for (const context of [`${"é".repeat(32_000)}\n`, `${"界".repeat(8_000)}\n`.repeat(3)]) {
    const f = fixture({ context });
    const summary = await f.run();
    const park = f.journal().read().find((row) => row.event === "task-human");
    expect(summary.done, String(park?.data.reason)).toEqual(["T1"]);
    const sizes = closureDiffSizes(f);
    const cap = sizes.full + sizes.incremental;
    expect(cap).toBeLessThan(DEFAULT_DIFF_CAP);
    expect(sizes.withContext).toBeGreaterThan(DEFAULT_DIFF_CAP);

    const exact = fixture({ context, cap });
    expect((await exact.run()).done).toEqual(["T1"]);
    const delivered = exact.a.prompts[1]?.match(/## Full base-to-head diff[\s\S]*?```diff\n([\s\S]*?)\n```/)?.[1] ?? "";
    expect(Buffer.byteLength(delivered)).toBe(sizes.withContext);
  }
}, 120_000);

test("an unchanged operator-allowlisted path stays out of the closure's full diff and its cap charge", async () => {
  const f = fixture({ outsideBytes: DEFAULT_DIFF_CAP + 1 });
  const summary = await f.run();
  const rows = f.journal().read();
  const park = rows.find((row) => row.event === "task-human");
  expect(summary.done, String(park?.data.reason)).toEqual(["T1"]);
  expect(rows.find((row) => row.event === "gate-result" && row.data.gate === "scope")?.data.details).toContain("out-of-scope but operator-allowlisted:\noutside.txt");
  expect(f.a.prompts).toHaveLength(2);
  const full = f.a.prompts[1]!.split("## Full base-to-head diff")[1];
  expect(full).toContain("+original hunk");
  expect(full).toContain("+repair hunk");
  expect(full).not.toContain("outside.txt");
}, 90_000);

test("test: a closure seat whose vendor became an author vendor after a reroute is not reused and the journal names why", async () => {
  const f = fixture({ reroute: true });
  expect((await f.run()).done).toEqual(["T1"]);
  const j = f.journal();
  const rows = j.read();
  expect(rows.filter((row) => row.event === "task-dispatch").map((row) => row.data.assignment)).toEqual([
    expect.objectContaining({ model: "fake-1" }), expect.objectContaining({ model: "fake-1" }),
    expect.objectContaining({ model: "fake-2" }),
  ]);
  expect(rows.find((row) => row.event === "task-done")?.data.authors).toEqual(["fake:fake-1", "fake:fake-2"]);
  expect(picks(j)).toEqual([
    expect.objectContaining({ reviewer: A, kept: false }),
    expect.objectContaining({ reviewer: B, closureReviewer: A, kept: false, reason: "shares author vendor fake-b" }),
  ]);
  expect(f.a.prompts).toHaveLength(1);
  expect(f.b.prompts[0]).toContain("## Full base-to-head diff");
}, 90_000);

test("test: a non-decisive review red or a missing closure provenance keeps the ordinary ladder pick and journals why", async () => {
  const both = fixture({ judgeRed: true });
  const summary = await both.run();
  const rows = both.journal().read();
  expect(summary.done, rows.filter((row) => row.event === "gate-result" && row.data.pass === false)
    .map((row) => String(row.data.details)).join("\n")).toEqual(["T1"]);
  const funding = rows.findIndex((row) => row.event === "repair-attempt");
  expect(rows.slice(0, funding).filter((row) => row.event === "gate-result" && row.data.pass === false).map((row) => row.data.gate))
    .toEqual(["acceptance", "review"]);
  expect(picks(both.journal()).at(-1)).toMatchObject({ reviewer: B, kept: false, reason: expect.stringContaining("non-decisive") });
  expect(both.b.prompts[0]).not.toContain("## Incremental diff");

  for (const missing of ["provenance", "commit"]) {
    const f = fixture();
    expect((await f.run({ driver: new StopAfterFunding() })).failed).toEqual(["T1"]);
    const j = f.journal();
    const events = j.read();
    const row = events.find((event) => event.event === "repair-attempt")!;
    if (missing === "provenance") delete row.data.reviewClosure;
    else Object.assign(row.data.reviewClosure as object, { reviewedCommit: "f".repeat(40) });
    writeFileSync(join(j.dir, "journal.jsonl"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    const configPath = join(f.repo, ".tickmarkr", "config.yaml");
    writeFileSync(configPath, readFileSync(configPath, "utf8").replace("[seat-a, seat-b]", "[seat-b, seat-a]"));
    expect((await f.run({ resume: true, retryFailed: true })).done).toEqual(["T1"]);
    expect(picks(j).at(-1)).toMatchObject({
      reviewer: B, kept: false, reason: expect.stringContaining(missing === "provenance" ? "missing closure provenance" : "reviewed commit is absent"),
    });
    expect(f.b.prompts[0]).not.toContain("## Incremental diff");
  }
}, 120_000);

test("test: a closure round's new finding on an unchanged hunk still blocks the merge", async () => {
  const f = fixture({ lateFinding: true });
  expect((await f.run()).human).toEqual(["T1"]);
  const rows = f.journal().read();
  expect(picks(f.journal()).at(-1)).toMatchObject({ reviewer: A, closureReviewer: A, kept: true });
  const reviews = rows.filter((row) => row.event === "gate-result" && row.data.gate === "review");
  expect(reviews).toHaveLength(2);
  expect(reviews[1]?.data).toMatchObject({ pass: false, findings: [expect.objectContaining({ note: late })] });
  expect(outstandingReviewFindings(rows, "T1").map((finding) => finding.note)).toEqual([late]);
  const prompt = f.a.prompts[1]!;
  const [incremental, full] = prompt.split("## Incremental diff")[1]!.split("## Full base-to-head diff");
  expect(incremental).not.toContain("original.txt");
  expect(full).toContain("+original hunk");
  expect(rows.some((row) => row.event === "merge")).toBe(false);
  expect(loadGraph(f.repo).tasks.map((task) => task.id)).toEqual(["T1"]);
}, 90_000);

test("a closure's incremental diff shows and charges only the task's files: a sibling's merged file and a repair-time allowlisted edit are neither shown nor charged", async () => {
  const repo = makeRepo({ "own.txt": "a\n", "foreign.txt": "f\n" });
  const commit = (message: string, changes: Record<string, string>) => {
    for (const [path, body] of Object.entries(changes)) writeFileSync(join(repo, path), body);
    git(repo, "add", "-A");
    git(repo, "commit", "--no-gpg-sign", "-m", message);
    return git(repo, "rev-parse", "HEAD").trim();
  };
  const base0 = git(repo, "rev-parse", "HEAD").trim();
  const reviewed = commit("own work", { "own.txt": "b\n" });
  // A sibling task merges onto the integration branch; the repair worktree is recreated on it.
  git(repo, "checkout", "-q", "--detach", base0);
  const base = commit("sibling merge", { "foreign.txt": `${"f".repeat(6_000)}\n` });
  git(repo, "cherry-pick", "--allow-empty", reviewed);
  commit("repair", { "own.txt": "c\n", "outside.txt": `${"o".repeat(6_000)}\n` });

  const own = ["own.txt"];
  const full = await fetchTaskDiff(repo, base, own);
  const incremental = await fetchTaskDiff(repo, reviewed, own);
  const unscoped = await fetchTaskDiff(repo, reviewed);
  expect(unscoped.full).toContain("foreign.txt");
  expect(unscoped.full).toContain("outside.txt");
  const cap = full.logicBytes + incremental.logicBytes;
  // Charging the foreign bytes would park material that fits.
  expect(full.logicBytes + unscoped.logicBytes).toBeGreaterThan(cap + 10_000);

  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-closure-"));
  writeFileSync(join(dir, "s.json"), JSON.stringify({ tasks: {}, review: { approve: true, issues: [] } }));
  const reviewer = new FakeAdapter(join(dir, "s.json"));
  const command = reviewer.headlessCommand.bind(reviewer);
  let prompt = "";
  reviewer.headlessCommand = (promptFile, model) => {
    prompt = readFileSync(promptFile, "utf8");
    return command(promptFile, model);
  };
  const author: Assignment = { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" };
  const channels: BillingChannel[] = [
    { adapter: "fake", vendor: "fake-a", model: "fake-1", channel: "sub", tier: "frontier" },
    { adapter: "fake", vendor: "fake-b", model: "fake-2", channel: "api", tier: "frontier" },
  ];
  const task = validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 8, acceptance: ["a"], gates: [...GATE_NAMES], files: own }],
  }).tasks[0]!;
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.gates.diffCap = cap;
  const finding = { class: "review:material", path: "own.txt", symbol: "own", note: "own.txt:1 — wrong value", fingerprint: "fp-own" };
  const result = await reviewGate(task, repo, base, author, channels, [reviewer], cfg, undefined, undefined, undefined, undefined,
    undefined, [], [], [], undefined, [], undefined, {
      closure: { reviewer: "fake:fake-2", verdictLine: 1, subject: reviewed, reviewedCommit: reviewed, findings: [finding] },
      retired: () => [],
    });
  expect(String(result.details)).not.toContain("diff exceeds verifiable cap");
  expect(prompt).toContain("## Incremental diff since the reviewed commit");
  expect(prompt).toContain("own.txt");
  expect(prompt).not.toContain("foreign.txt");
  expect(prompt).not.toContain("outside.txt");
}, 60_000);
