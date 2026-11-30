import { execSync } from "node:child_process";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import type { Assignment, BillingChannel } from "../../src/adapters/types.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { reviewGate } from "../../src/gates/review.js";
import { costSource, persistTestCost, type TestCostRow } from "../../src/gates/test-cost.js";
import { GATE_NAMES, validateGraph } from "../../src/graph/schema.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

const task = validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
  tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 8, acceptance: ["a"], gates: [...GATE_NAMES] }] }).tasks[0]!;
const author: Assignment = { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" };
const CH: BillingChannel[] = [
  { adapter: "fake", vendor: "fake-a", model: "fake-1", channel: "sub", tier: "frontier" },
  { adapter: "fake", vendor: "fake-b", model: "fake-2", channel: "api", tier: "frontier" },
];
const baseline = { provenance: { baseRef: "b".repeat(40), capturedAt: "2026-11-27T00:00:00.000Z" }, commands: { test: { exitCode: 0, fingerprints: [] } } };

async function brief(repo: string, base: string, artifactDir: string, files = task.files): Promise<string> {
  const dir = makeTestTempDir("tickmarkr-cost-rev-");
  writeFileSync(join(dir, "s.json"), JSON.stringify({ tasks: {}, review: { approve: true, findings: [] } }));
  const fake = new FakeAdapter(join(dir, "s.json"));
  const command = fake.headlessCommand.bind(fake);
  let prompt = "";
  fake.headlessCommand = (file, model) => { prompt = readFileSync(file, "utf8"); return command(file, model); };
  await reviewGate({ ...task, files }, repo, base, author, CH, [fake], structuredClone(DEFAULT_CONFIG), undefined, undefined, artifactDir);
  return prompt;
}

const row = (subject: string, source: string | null): TestCostRow => ({
  subject, nonce: "n".repeat(32), manifestReport: "/r.json", baseline: { commit: baseline.provenance.baseRef, timingOrigin: baseline.provenance.capturedAt, tree: "read" },
  capacity: { candidate: { forkCap: 3, cores: 8 }, baseline: { forkCap: 3, cores: 8 } }, scale: null, scaleFiles: 0, grownRule: "unmeasured",
  sources: { candidate: "test-reporter", baseline: "test-reporter" }, source, counts: { files: 1, additions: 1, suspects: 1, unmeasured: 0 },
  files: [{ file: "tests/new.test.ts", project: "", basis: "proven-addition", verdict: "new-over-15s", candidateMs: 40_000 }],
});

test("the first review brief carries the static cost line with no measured delta while a later round shows only a matching persisted report or no cost report yet", async () => {
  const repo = makeRepo({ "a.txt": "x\n" });
  const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
  mkdirSync(join(repo, "tests"), { recursive: true });
  writeFileSync(join(repo, "tests/new.test.ts"), "test('slow', async () => {\n  await new Promise((r) => setTimeout(r, 2000));\n  await runDaemon(repo);\n});\n");
  execSync("git add -A && git commit -m work --no-gpg-sign", { cwd: repo });
  const head = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
  const artifacts = makeTestTempDir("tickmarkr-cost-art-");
  writeFileSync(join(artifacts, "baseline.json"), JSON.stringify(baseline));
  const staticLine = "static cost (from the diff alone): 1 new test file (tests/new.test.ts)";

  const first = await brief(repo, base, artifacts);
  expect(first).toContain(`## Test cost (report only, never a gate)\n${staticLine}\nmeasured cost: no cost report yet\n`);
  expect(first).not.toContain("measured cost (persisted report)");
  // today's order is kept: the cost section sits between the suite budget and the diff
  const at = (s: string) => first.indexOf(s);
  expect(at("## Reviewer suite budget")).toBeLessThan(at("## Test cost"));
  expect(at("## Test cost")).toBeLessThan(at("## Diff"));

  persistTestCost(artifacts, "T1", row(head, costSource(baseline)));
  const matching = await brief(repo, base, artifacts);
  expect(matching).toContain(staticLine);
  expect(matching).toContain(`measured cost (persisted report): subject ${head.slice(0, 12)}`);
  expect(matching).toContain("tests/new.test.ts proven addition 40.0 s");

  for (const stale of [row("d".repeat(40), costSource(baseline)), row(head, "other@source")]) {
    persistTestCost(artifacts, "T1", stale);
    const later = await brief(repo, base, artifacts);
    expect(later).toContain("measured cost: no cost report yet");
    expect(later).not.toContain("measured cost (persisted report)");
  }
}, 60_000);

test("the static cost line counts only Git additions in scope, including empty test files and paths with spaces or Unicode", async () => {
  const repo = makeRepo({ "tests/old.test.ts": "test('existing', () => {});\n", "tests/modified.test.ts": "test('modify', () => {});\n",
    "tests/deleted.test.ts": "test('delete', () => {});\n" });
  const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
  const artifacts = makeTestTempDir("tickmarkr-cost-art-");
  // a zero-cost diff and no report: nothing to say, so the brief keeps the bytes review.test.ts pins
  writeFileSync(join(repo, "tests/modified.test.ts"), "await runDaemon(repo);\nawait sleep(1000);\n");
  execSync("git commit -qam plain --no-gpg-sign", { cwd: repo });
  const plain = await brief(repo, base, artifacts);
  expect(plain).not.toContain("## Test cost");
  // An invalid artifact still gives the fallback when there are zero additions.
  writeFileSync(join(artifacts, "test-cost-T1.json"), "{}");
  const later = await brief(repo, base, artifacts);
  expect(later).toContain("## Test cost (report only, never a gate)\nstatic cost (from the diff alone): 0 new test files\nmeasured cost: no cost report yet\n");
  execSync("git mv tests/old.test.ts tests/renamed.test.ts", { cwd: repo });
  unlinkSync(join(repo, "tests/deleted.test.ts"));
  writeFileSync(join(repo, "tests/empty.test.ts"), "");
  writeFileSync(join(repo, "tests/two words.test.ts"), "await sleep(1000);\nawait runDaemon(repo);\n");
  writeFileSync(join(repo, "tests/é.test.ts"), "// runDaemon(x)\n");
  writeFileSync(join(repo, "out-of-scope.test.ts"), "");
  execSync("git add -A && git commit -qm work --no-gpg-sign", { cwd: repo });
  const shown = await brief(repo, base, artifacts, ["tests/**"]);
  expect(shown).toContain("static cost (from the diff alone): 3 new test files (tests/empty.test.ts, tests/two words.test.ts, tests/é.test.ts)\n");
}, 60_000);

test("a legacy baseline or an incomplete persisted report never shows a measured line", async () => {
  const repo = makeRepo({ "a.txt": "x\n" });
  const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
  mkdirSync(join(repo, "tests"), { recursive: true });
  writeFileSync(join(repo, "tests/n.test.ts"), "test('n', () => {});\n");
  execSync("git add -A && git commit -qm work --no-gpg-sign", { cwd: repo });
  const head = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
  const legacy = makeTestTempDir("tickmarkr-cost-art-");
  writeFileSync(join(legacy, "baseline.json"), JSON.stringify({ commands: {} }));
  persistTestCost(legacy, "T1", row(head, "unknown@unknown"));
  expect(costSource({})).toBeNull();
  const old = await brief(repo, base, legacy);
  expect(old).toContain("measured cost: no cost report yet");
  const partial = makeTestTempDir("tickmarkr-cost-art-");
  writeFileSync(join(partial, "baseline.json"), JSON.stringify(baseline));
  const valid = row(head, costSource(baseline));
  for (const incompleteRow of [
    { subject: head, source: valid.source },
    { ...valid, baseline: {}, sources: {} },
    { ...valid, baseline: { ...valid.baseline, commit: null } },
    { ...valid, baseline: { ...valid.baseline, timingOrigin: "" } },
    { ...valid, sources: { candidate: valid.sources.candidate } },
    { ...valid, sources: { baseline: valid.sources.baseline } },
  ]) {
    writeFileSync(join(partial, "test-cost-T1.json"), JSON.stringify(incompleteRow));
    const incomplete = await brief(repo, base, partial);
    expect(incomplete).toContain("measured cost: no cost report yet");
    expect(incomplete).not.toContain("measured cost (persisted report)");
  }
}, 60_000);
