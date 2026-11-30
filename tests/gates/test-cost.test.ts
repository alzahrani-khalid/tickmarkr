import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { report } from "../../src/cli/commands/report.js";
import { status } from "../../src/cli/commands/status.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import type { Baseline } from "../../src/gates/baseline.js";
import { runGates, type GateEvent } from "../../src/gates/run-gates.js";
import { buildTestCostRow, classifyTestCost, testCostLines, type CandidateRecord, type TestCostRow } from "../../src/gates/test-cost.js";
import { validateGraph } from "../../src/graph/schema.js";
import { runDaemon } from "../../src/run/daemon.js";
import * as git from "../../src/run/git.js";
import { Journal } from "../../src/run/journal.js";
import { COMMIT, makeRepo, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const capacity = (forkCap: number) => ({ forkCap, cores: availableParallelism() });
const author = { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" } as const;
const taskOptions = { files: ["work.txt", "tests/**"], gates: ["build", "test", "lint", "evidence", "scope"] as const };
const task = validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks: [T("T1", taskOptions)] }).tasks[0]!;
const ignore = "node_modules\n.tickmarkr/\ntests/gen.test.ts\n";
const s = (n: number) => n * 1000;

beforeEach(() => {
  vi.stubEnv(git.FORK_CAP_ENV, "3");
  vi.stubEnv("npm_config_ignore_scripts", "true");
  // Each fake Vitest script has a fresh path. Its shared cache entries race the census filesystem snapshot.
  vi.stubEnv("NODE_DISABLE_COMPILE_CACHE", "1");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** A stand-in vitest: lists tests/*.test.ts and reports per-file durations, the candidate's once work.txt says so. */
function fakeVitest(repo: string, dir: string, durations: { base: Record<string, number>; candidate: Record<string, number> }, mode: "green" | "dirt" | "generate" = "green") {
  const log = join(dir, "launches");
  writeFileSync(join(dir, "durations.json"), JSON.stringify(durations));
  mkdirSync(join(repo, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(repo, "node_modules/.bin/vitest"), `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const mode = ${JSON.stringify(mode)}, log = ${JSON.stringify(log)}, durations = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, "durations.json"))}, 'utf8'));
const files = fs.readdirSync('tests').filter(f => f.endsWith('.test.ts')).sort().map(f => 'tests/' + f);
if (process.argv[2] === 'list') { console.log(JSON.stringify(files.map(file => ({ file: path.resolve(file) })))); process.exit(0); }
const nonce = process.env.TICKMARKR_TEST_NONCE, first = !fs.existsSync(log);
fs.appendFileSync(log, nonce + '\\n');
const side = fs.readFileSync('work.txt', 'utf8').includes('candidate') ? durations.candidate : durations.base;
if (mode === 'dirt' && side === durations.candidate) fs.writeFileSync('work.txt', 'candidate, then dirt from the test\\n');
if (mode === 'generate' && first) fs.writeFileSync('tests/gen.test.ts', '');
const now = Date.now();
const report = { nonce, requested: files, duplicateCompletions: [],
  started: Object.fromEntries(files.map(f => [f, now])),
  completed: Object.fromEntries(files.map(f => [f, { status: 'passed', at: now, failures: [], tests: { passed: 1, failed: 0, skipped: 0 } }])),
  fileDurations: Object.fromEntries(files.filter(f => side[f] !== undefined).map(f => [JSON.stringify([f, '']), { file: f, project: '', durationMs: side[f] }])),
  certificate: { at: now, exitCode: 0, errors: 0, diagnostics: [] } };
// A baseline capture binds its destination and nonce in the reporter it passes; honour it as vitest would.
const bound = process.argv.find(a => a.startsWith('--reporter=') && a.endsWith('.mjs'));
const source = bound ? fs.readFileSync(bound.slice('--reporter='.length), 'utf8') : '';
const boundNonce = /nonce: ("[^"]+")/.exec(source), boundPath = /this\\.path = ("[^"]+")/.exec(source);
if (boundNonce && boundPath) fs.writeFileSync(JSON.parse(boundPath[1]), JSON.stringify({ ...report, nonce: JSON.parse(boundNonce[1]) }));
else fs.writeFileSync(process.env.TICKMARKR_TEST_REPORT, JSON.stringify(report));
process.exit(0);
`, { mode: 0o755 });
  return { log, launches: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
}

const tests = (names: string[]) => Object.fromEntries(names.map((n) => [`tests/${n}.test.ts`, ""]));
const same = (names: string[], ms: number) => Object.fromEntries(names.map((n) => [`tests/${n}.test.ts`, ms]));

/** One gate round on a candidate commit; the cost rows are the round's test-cost notes. */
async function round(o: { base: string[]; added?: string[]; durations: { base: Record<string, number>; candidate: Record<string, number> }; mode?: "green" | "dirt" | "generate"; baselineDurations?: Record<string, number>; failNote?: boolean; finalDirt?: boolean }) {
  const repo = makeRepo({ ".gitignore": ignore, "work.txt": "base\n", ...tests(o.base) });
  const baseRef = await git.gitHead(repo);
  const dir = makeTestTempDir("test-cost-");
  const runner = fakeVitest(repo, dir, o.durations, o.mode);
  for (const [file] of Object.entries(tests(o.added ?? []))) writeFileSync(join(repo, file), "");
  writeFileSync(join(repo, "work.txt"), "candidate\n");
  await git.shGitOk(`${COMMIT} candidate`, repo);
  const fileDurations = Object.entries(o.baselineDurations ?? o.durations.base).map(([file, durationMs]) => ({ file, project: "", durationMs }));
  const baseline: Baseline = { provenance: { baseRef, capturedAt: "2026-11-27T00:00:00.000Z" },
    commands: { test: { exitCode: 0, fingerprints: [], fileDurations, capacity: capacity(3) } } };
  const cfg = structuredClone(DEFAULT_CONFIG);
  const script = join(dir, "review.json");
  writeFileSync(script, JSON.stringify({ tasks: {}, review: { approve: true, findings: [] } }));
  const fake = o.finalDirt ? new FakeAdapter(script) : undefined;
  const gatedTask = fake ? { ...task, gates: [...task.gates, "review" as const] } : task;
  const notes: Extract<GateEvent, { phase: "note" }>[] = [];
  const { results } = await runGates(gatedTask, {
    worktree: repo, baseRef, author, artifactDir: dir, result: { ok: true, summary: "done", deviations: [], raw: "" },
    commands: { test: "vitest run" }, baseline, channels: fake?.channels(cfg) ?? [], adapters: fake ? [fake] : [], cfg, selectTests: false,
    onGate: async (e) => {
      if (e.phase === "end" && e.gate === "test" && e.result.pass && o.finalDirt) {
        writeFileSync(join(repo, "work.txt"), "dirty after proof freshness was checked\n");
      }
      if (e.phase === "note" && e.name === "test-cost") {
        notes.push(e);
        if (o.failNote) throw new Error("journal write failed");
      }
    },
  });
  const testRow = results.find((r) => r.gate === "test")!;
  return { repo, baseRef, dir, results, testRow, rows: notes.map((n) => n.payload as unknown as TestCostRow), runner };
}

const fileOf = (row: Pick<TestCostRow, "files">, file: string) => row.files.find((f) => f.file === file);

test("a green test gate journals one attributed test-cost row for its suspect files that status and report then show", async () => {
  const names = ["a", "b", "c", "d", "e", "f"];
  const { repo, fake } = setupRepo([T("T1", taskOptions)], {
    tasks: { T1: [{ shell: `echo candidate > work.txt && ${COMMIT} candidate`, result: { ok: true, summary: "done" } }] },
  }, "concurrency: 1\ngates:\n  test: \"vitest run\"\n");
  writeFileSync(join(repo, ".gitignore"), ignore);
  writeFileSync(join(repo, "work.txt"), "base\n");
  mkdirSync(join(repo, "tests"));
  for (const file of Object.keys(tests(names))) writeFileSync(join(repo, file), "");
  await git.shGitOk(`${COMMIT} fixture`, repo);
  const baseRef = await git.gitHead(repo);
  fakeVitest(repo, makeTestTempDir("test-cost-daemon-"), { base: same(names, s(10)), candidate: { ...same(names, s(10)), "tests/f.test.ts": s(40) } });
  const runId = "run-test-cost-green";
  const run = await runDaemon(repo, { adapters: [fake], runId });
  const events = Journal.open(repo, runId).read();
  const rows = events.filter((e) => e.event === "test-cost");
  expect(rows, JSON.stringify(run)).toHaveLength(1);
  expect(rows[0]!.taskId).toBe("T1");
  const row = rows[0]!.data as unknown as TestCostRow;
  const gate = events.filter((e) => e.event === "gate-result" && e.data.gate === "test").at(-1)!.data;
  expect(gate.pass).toBe(true);
  // attributed: the proof's nonce and manifest report, the capture's actual commit, both capacities and sources
  expect(row.nonce).toBe(gate.nonce);
  expect(row.manifestReport).toMatch(new RegExp(`test-manifest-report-${row.nonce}\\.json$`));
  expect(row.baseline.commit).toBe(baseRef);
  expect(row.baseline.timingOrigin).toEqual(expect.any(String));
  expect(row.capacity).toEqual({ candidate: capacity(3), baseline: capacity(3) });
  expect(row.sources).toEqual({ candidate: "test-reporter", baseline: "test-reporter" });
  expect(row.scale).toBe(1);
  expect(row.counts).toMatchObject({ files: 6, suspects: 1, unmeasured: 0 });
  expect(row.files).toEqual([expect.objectContaining({ file: "tests/f.test.ts", basis: "pre-existing", verdict: "grown", candidateMs: s(40), baselineMs: s(10) })]);
  // the proof's subject is the worker's candidate commit the full job measured
  expect((await git.shGitOk(`git log -1 --format=%s ${row.subject}`, repo)).trim()).toBe("candidate");

  const shown = "tests/f.test.ts grown 40.0 s vs 10.0 s scaled";
  const st = await status([runId], repo);
  expect(st).toContain("test cost — report only, never a gate:");
  expect(st).toContain(shown);
  const text = await report([runId], repo);
  expect(text).toContain("test cost — report only, never a gate:");
  expect(text).toContain(shown);
  expect(await report([runId, "--md"], repo)).toContain(`## Test cost\n\n- T1 subject ${row.subject.slice(0, 12)}`);
}, 180_000);

test("a superseded or dirty-discarded execution journals no cost row, and a pre-existing file lacking timing is journaled unmeasured with its reason", async () => {
  const names = ["a", "b", "c"];
  const dirty = await round({ base: names, durations: { base: same(names, s(1)), candidate: same(names, s(1)) }, mode: "dirt" });
  expect(dirty.testRow.pass).toBe(false);
  expect(dirty.testRow.meta?.dirtyWorktree).toBe(true);
  expect(dirty.rows).toEqual([]);

  const finalDirt = await round({ base: names, durations: { base: same(names, s(1)), candidate: same(names, s(1)) }, finalDirt: true });
  expect(finalDirt.testRow.pass, finalDirt.testRow.details).toBe(true);
  expect(finalDirt.results.at(-1)).toMatchObject({ gate: "review", pass: false, meta: { dirtyAtRoundEnd: true } });
  expect(finalDirt.rows).toEqual([]);
  expect(existsSync(join(finalDirt.dir, "test-cost-T1.json"))).toBe(false);

  // b has no baseline timing; the first job generates a test the runner then lists, so a fresh job supersedes it
  const superseded = await round({ base: names, durations: { base: same(names, s(1)), candidate: same(names, s(1)) },
    baselineDurations: same(["a", "c"], s(1)), mode: "generate" });
  const launched = superseded.runner.launches();
  expect(superseded.testRow.pass, superseded.testRow.details).toBe(true);
  expect(launched).toHaveLength(2);
  expect(superseded.rows).toHaveLength(1);
  const [row] = superseded.rows;
  expect(row!.nonce).toBe(launched[1]);
  expect(row!.nonce).toBe(superseded.testRow.meta?.nonce);
  expect(fileOf(row!, "tests/b.test.ts")).toMatchObject({ basis: "pre-existing", verdict: "unmeasured", reason: "no baseline record", candidateMs: s(1) });
  expect(fileOf(row!, "tests/gen.test.ts")).toMatchObject({ basis: "proven-addition", verdict: "unmeasured", reason: "no candidate record" });
}, 120_000);

test("a forty-second new test file is journaled as a proven addition with its basis while the test gate stays green", async () => {
  const names = ["a", "b"];
  const r = await round({ base: names, added: ["boundary", "slow"], durations: {
    base: same(names, s(1)), candidate: { ...same(names, s(1)), "tests/boundary.test.ts": s(15), "tests/slow.test.ts": s(40) },
  } });
  expect(r.testRow.pass, r.testRow.details).toBe(true);
  expect(r.rows).toHaveLength(1);
  const slow = fileOf(r.rows[0]!, "tests/slow.test.ts");
  expect(slow).toEqual({ file: "tests/slow.test.ts", project: "", basis: "proven-addition", verdict: "new-over-15s", candidateMs: s(40) });
  expect(slow).not.toHaveProperty("baselineMs");
  expect(fileOf(r.rows[0]!, "tests/boundary.test.ts")).toMatchObject({ verdict: "within", candidateMs: s(15) });
  expect(r.rows[0]!.counts).toMatchObject({ additions: 2, suspects: 1 });
}, 120_000);

test("a pre-existing file past both grown thresholds after the run-wide median scale is journaled grown, one exactly at a threshold is not, and fewer than five comparable files leave the rule unmeasured", () => {
  const rec = (file: string, durationMs: number): CandidateRecord => ({ file, project: "", durationMs, status: "passed" });
  const entry = (pairs: [string, number][]) => ({ exitCode: 0, fingerprints: [], capacity: capacity(3), fileDurations: pairs.map(([file, durationMs]) => ({ file, project: "", durationMs })) });
  const steady = ["a", "b", "c", "d", "e"].map((n) => `tests/${n}.test.ts`);
  // five steady files ran at twice their baseline: the run-wide median ratio is 2
  const base: [string, number][] = [...steady.map((f) => [f, s(10)] as [string, number]), ["tests/grown.test.ts", s(10)], ["tests/delta-edge.test.ts", s(10)], ["tests/ratio-edge.test.ts", s(40)]];
  const cand = [...steady.map((f) => rec(f, s(20))),
    rec("tests/grown.test.ts", s(40)), // scaled 20 s: +20 s and +100%
    rec("tests/delta-edge.test.ts", s(35)), // scaled 20 s: exactly +15 s
    rec("tests/ratio-edge.test.ts", s(120))]; // scaled 80 s: +40 s, exactly +50%
  const manifest = base.map(([f]) => f);
  const measured = classifyTestCost({ manifest, candidate: cand, entry: entry(base), candidateCapacity: capacity(3), inBaselineTree: () => true });
  expect(measured.scale).toBe(2);
  expect(measured.grownRule).toBe("measured");
  expect(measured.files.map((f) => [f.file, f.verdict])).toEqual([["tests/grown.test.ts", "grown"]]);
  expect(measured.files[0]).toMatchObject({ baselineMs: s(10), scaledBaselineMs: s(20), candidateMs: s(40) });

  const few = classifyTestCost({ manifest: manifest.slice(4, 6), candidate: cand, entry: entry(base), candidateCapacity: capacity(3), inBaselineTree: () => true });
  expect(few.scale).toBeNull();
  expect(few.grownRule).toBe("unmeasured");
  expect(fileOf(few, "tests/grown.test.ts")).toMatchObject({ verdict: "rule-unmeasured" });
  expect(few.counts.suspects).toBe(0);

  const mismatch = classifyTestCost({ manifest, candidate: cand, entry: entry(base), candidateCapacity: capacity(4), inBaselineTree: () => true });
  expect(mismatch.files.every((f) => f.reason === "capacity mismatch")).toBe(true);
});


// ── Repair rulings (review round 1): each test drives the production entry the finding names. ──

const pass = (file: string, durationMs: number, project = "", status: CandidateRecord["status"] = "passed"): CandidateRecord => ({ file, project, durationMs, status });
const entryOf = (records: { file: string; project?: string; durationMs: number }[], extra: Record<string, unknown> = {}) =>
  ({ exitCode: 0, fingerprints: [], capacity: capacity(3), fileDurations: records, ...extra });

test("a continuation's cost row times first-pass files from the first report and binds the job's subject and the real baseline tree", async () => {
  const repo = makeRepo({ "work.txt": "base\n" });
  // A baseline commit whose tree lists 12,000 long paths: its whole-tree read outgrows a default stdout buffer.
  const blob = execSync("git hash-object -w --stdin", { cwd: repo, input: "", encoding: "utf8" }).trim();
  const listed = ["a", "b", "c", "d", "e", "f"].map((n) => `tests/${n}.test.ts`);
  const names = [...listed, ...Array.from({ length: 12_000 }, (_, i) => `deep/${"x".repeat(140)}-${i}.txt`)];
  const indexFile = join(makeTestTempDir("test-cost-index-"), "index");
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  execFileSync("git", ["update-index", "--add", "--index-info"], { cwd: repo, env, input: names.map((n) => `100644 blob ${blob}\t${n}`).join("\n") + "\n" });
  const tree = execFileSync("git", ["write-tree"], { cwd: repo, env, encoding: "utf8" }).trim();
  const baseCommit = execFileSync("git", ["commit-tree", tree, "-m", "baseline"], { cwd: repo, encoding: "utf8" }).trim();
  const subject = await git.gitHead(repo);
  // A clean same-tree HEAD change after the invocation bound its subject, and an inherited GIT_DIR elsewhere.
  execSync("git commit -q --allow-empty --no-gpg-sign -m later", { cwd: repo });
  vi.stubEnv("GIT_DIR", join(makeRepo({ "other.txt": "o\n" }), ".git"));
  const dir = makeTestTempDir("test-cost-legs-");
  const first = join(dir, "first.json"), cont = join(dir, "cont.json");
  const manifest = [...listed, "tests/new.test.ts"];
  const report = (nonce: string, records: CandidateRecord[]) => ({ nonce, requested: manifest, started: {}, duplicateCompletions: [],
    completed: Object.fromEntries(records.map((r) => [r.file, { at: 1, status: "passed", failures: [] }])),
    fileDurations: Object.fromEntries(records.map((r) => [JSON.stringify([r.file, r.project]), { file: r.file, project: r.project, durationMs: r.durationMs }])),
    certificate: { at: 1, exitCode: 0, errors: 0, diagnostics: [] } });
  writeFileSync(first, JSON.stringify(report("n1", ["a", "b", "c", "d", "e"].map((n) => pass(`tests/${n}.test.ts`, s(10))))));
  writeFileSync(first + ".job.json", JSON.stringify({ subject: { commit: subject } }));
  writeFileSync(cont, JSON.stringify(report("n2", [pass("tests/f.test.ts", s(40)), pass("tests/new.test.ts", s(40))])));
  const baseline: Baseline = { provenance: { baseRef: baseCommit, capturedAt: "2026-11-27T00:00:00.000Z" },
    commands: { test: entryOf(listed.map((file) => ({ file, project: "", durationMs: s(10) }))) as Baseline["commands"]["test"] } };
  const proof = { gate: "test", pass: true, details: "", capacity: capacity(3),
    meta: { reportPath: cont, nonce: "n2", manifest, recovery: { firstNonce: "n1", firstReportPath: first, retryNonce: "n2", files: ["tests/f.test.ts", "tests/new.test.ts"] } } };
  const row = buildTestCostRow(repo, proof as never, baseline)!;
  expect(row.subject).toBe(subject);
  expect(row.baseline).toMatchObject({ commit: baseCommit, tree: "read" });
  expect(row.counts).toMatchObject({ files: 7, unmeasured: 0, additions: 1 });
  expect(row.scale).toBe(1);
  expect(row.files).toEqual([
    expect.objectContaining({ file: "tests/f.test.ts", basis: "pre-existing", verdict: "grown", candidateMs: s(40) }),
    expect.objectContaining({ file: "tests/new.test.ts", basis: "proven-addition", verdict: "new-over-15s" }),
  ]);
}, 120_000);

test("an unmeasured pre-existing file names the closed-list reason its records earn", () => {
  const f = "tests/a.test.ts";
  const run = (entry: ReturnType<typeof entryOf> | undefined, candidate = [pass(f, s(5))]) =>
    classifyTestCost({ manifest: [f], candidate, entry: entry as never, candidateCapacity: capacity(3), inBaselineTree: () => true }).files[0]?.reason;
  expect(run(entryOf([{ file: f, project: "", durationMs: s(5) }, { file: f, project: "", durationMs: s(6) }]))).toBe("duplicate");
  expect(run(undefined)).toBe("no baseline record");
  expect(run(entryOf([]))).toBe("no baseline record");
  expect(run(entryOf([{ file: f, durationMs: s(5) }]))).toBe("legacy record");
  expect(run(entryOf([{ file: f, project: "", durationMs: s(5) }], { partial: true }))).toBe("partial capture");
  expect(run(entryOf([{ file: f, project: "", durationMs: s(5) }]), [])).toBe("no candidate record");
  expect(run({ ...entryOf([{ file: f, project: "", durationMs: s(5) }]), capacity: capacity(4) })).toBe("capacity mismatch");
});

test("only passed candidate modules with positive finite timings on both sides and a nonfailed baseline price the scale", () => {
  const pairs = [
    { file: "fast.test.ts", baseline: 100, candidate: pass("fast.test.ts", 100) },
    { file: "grown.test.ts", baseline: 10_000, candidate: pass("grown.test.ts", 100_000) },
    { file: "skipped.test.ts", baseline: 100, candidate: pass("skipped.test.ts", 100, "", "skipped") },
    { file: "failed.test.ts", baseline: 100, candidate: pass("failed.test.ts", 100, "", "failed") },
    { file: "failed-baseline.test.ts", baseline: 100, failed: true as const, candidate: pass("failed-baseline.test.ts", 100) },
    { file: "zero.test.ts", baseline: 100, candidate: pass("zero.test.ts", 0) },
    { file: "zero-baseline.test.ts", baseline: 0, candidate: pass("zero-baseline.test.ts", 100) },
    { file: "infinite.test.ts", baseline: 100, candidate: pass("infinite.test.ts", Infinity) },
    { file: "infinite-baseline.test.ts", baseline: Infinity, candidate: pass("infinite-baseline.test.ts", 100) },
  ];
  const row = classifyTestCost({
    manifest: pairs.map((p) => p.file),
    candidate: pairs.map((p) => p.candidate),
    entry: entryOf(pairs.map((p) => ({ file: p.file, project: "", durationMs: p.baseline, failed: p.failed }))),
    candidateCapacity: capacity(3),
    inBaselineTree: () => true,
  });
  expect(row).toMatchObject({ scaleFiles: 2, scale: null, grownRule: "unmeasured", counts: { suspects: 0 } });
  expect(row.files.find((f) => f.file === "grown.test.ts")).toMatchObject({ verdict: "rule-unmeasured" });
});

test("fractional reporter durations preserve strict grown thresholds and a finite, positive median", () => {
  const files = ["a", "b", "c", "d", "e", "f", "g"].map((n) => `tests/${n}.test.ts`);
  const all = (cand: CandidateRecord[], base: [string, number][]) =>
    classifyTestCost({ manifest: base.map(([x]) => x), candidate: cand, entry: entryOf(base.map(([file, durationMs]) => ({ file, project: "", durationMs }))) as never, candidateCapacity: capacity(3), inBaselineTree: () => true });
  // median 3/11: baseline 110 s scales to exactly 30 s, so 45 s is exactly +15 s
  const delta = all([...files.slice(0, 5).map((x) => pass(x, 3_000)), pass(files[5]!, 45_000)],
    [...files.slice(0, 5).map((x) => [x, 11_000] as [string, number]), [files[5]!, 110_000]]);
  expect(delta.grownRule).toBe("measured");
  expect(delta.files).toEqual([]);
  // median 17/7: baseline 350 s scales to exactly 850 s, so 1275 s is exactly +50%
  const ratio = all([...files.slice(0, 5).map((x) => pass(x, 17_000)), pass(files[5]!, 1_275_000)],
    [...files.slice(0, 5).map((x) => [x, 7_000] as [string, number]), [files[5]!, 350_000]]);
  expect(ratio.files).toEqual([]);
  // a generalised control: one millisecond past both bounds is grown
  const over = all([...files.slice(0, 5).map((x) => pass(x, 17_000)), pass(files[5]!, 1_275_001)],
    [...files.slice(0, 5).map((x) => [x, 7_000] as [string, number]), [files[5]!, 350_000]]);
  expect(over.files.map((x) => x.verdict)).toEqual(["grown"]);

  const subjects: [string, number, number][] = [
    ["delta-over.test.ts", 10_000.125, 25_000.25],
    ["ratio-over.test.ts", 40_000.2, 60_000.4],
    ["delta-edge.test.ts", 10_000.125, 25_000.125],
    ["ratio-edge.test.ts", 40_000.375, 60_000.5625],
    ["decimal-ratio-edge.test.ts", 40_000.2, 60_000.3],
  ];
  const withUnchangedFiles = (unchanged: string[]) => all(
    [...unchanged.map((file) => pass(file, 10_000)), ...subjects.map(([file, , candidate]) => pass(file, candidate))],
    [...unchanged.map((file): [string, number] => [file, 10_000]), ...subjects.map(([file, baseline]): [string, number] => [file, baseline])],
  );
  // The fractional subjects also contribute to the median. An equal split puts 1 and 1.5 in the middle.
  expect(withUnchangedFiles(files.slice(0, subjects.length))).toMatchObject({ scale: 1.25, scaleFiles: 2 * subjects.length, files: [] });
  // A majority of unchanged files fixes the scale at 1 for both odd and even totals.
  for (const count of [subjects.length + 1, subjects.length + 2]) {
    const fractional = withUnchangedFiles(files.slice(0, count));
    expect(fractional.scaleFiles).toBe(count + subjects.length);
    expect(fractional.scale).toBe(1);
    expect(fractional.files).toEqual([
      expect.objectContaining({ file: "delta-over.test.ts", candidateMs: 25_000.25, scaledBaselineMs: 10_000.125, verdict: "grown" }),
      expect.objectContaining({ file: "ratio-over.test.ts", candidateMs: 60_000.4, scaledBaselineMs: 40_000.2, verdict: "grown" }),
    ]);
  }

  const minimum = files.slice(0, 5);
  const tiny = all(minimum.map((file) => pass(file, 0.3)), minimum.map((file) => [file, 0.2]));
  expect(tiny).toMatchObject({ scaleFiles: 5, scale: 1.5, grownRule: "measured", files: [] });
  for (const [baseline, candidate] of [[1e-200, 1e200], [1e200, 1e-200]]) {
    const unusable = all(minimum.map((file) => pass(file, candidate!)), minimum.map((file) => [file, baseline!]));
    expect(unusable).toMatchObject({ scaleFiles: 5, scale: null, grownRule: "unmeasured" });
    expect(unusable.files).toHaveLength(5);
    expect(unusable.files.every((f) => f.verdict === "rule-unmeasured")).toBe(true);
  }
});

test("a failing cost-note write leaves the accepted test result returned and green", async () => {
  const names = ["a", "b"];
  const r = await round({ base: names, durations: { base: same(names, s(1)), candidate: same(names, s(1)) }, failNote: true });
  expect(r.rows).toHaveLength(1);
  expect(r.testRow.pass, r.testRow.details).toBe(true);
}, 120_000);

test("the shared renderer names each record's project and the manifest report, and keeps a filename's control bytes as data", () => {
  const row: TestCostRow = { subject: "s".repeat(40), nonce: "n".repeat(32), manifestReport: "/runs/test-manifest-report-n.json",
    baseline: { commit: "b".repeat(40), timingOrigin: "2026-11-27T00:00:00.000Z", tree: "read" }, capacity: { candidate: capacity(3), baseline: capacity(3) },
    scale: null, scaleFiles: 0, grownRule: "unmeasured", sources: { candidate: "test-reporter", baseline: "test-reporter" }, source: "x@y",
    counts: { files: 3, additions: 0, suspects: 0, unmeasured: 3 },
    files: [{ file: "tests/a.test.ts", project: "unit", basis: "pre-existing", verdict: "unmeasured", reason: "no baseline record" },
      { file: "tests/a.test.ts", project: "e2e", basis: "pre-existing", verdict: "unmeasured", reason: "no baseline record" },
      { file: "tests/evil\n- T9 forged\u001b[31m.test.ts", project: "", basis: "pre-existing", verdict: "unmeasured", reason: "no baseline record" }] };
  const lines = testCostLines([{ event: "test-cost", taskId: "T1", data: row as never }, { event: "test-cost", taskId: "T2", data: { files: [{}] } }]);
  expect(lines).toHaveLength(2);
  const shown = lines[1]!;
  expect(shown).toContain("tests/a.test.ts [unit] unmeasured");
  expect(shown).toContain("tests/a.test.ts [e2e] unmeasured");
  expect(shown).toContain("report /runs/test-manifest-report-n.json");
  expect(shown).not.toMatch(/[\n\u001b]/);
  expect(shown).toContain("tests/evil\\u000a- T9 forged\\u001b[31m.test.ts");
});
