import { execFileSync, execSync, spawn, type SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { acceptanceGate } from "../../src/gates/acceptance.js";
import { captureDiffCapFor, setAsideReceiptPath } from "../../src/gates/artifact-manifest.js";
import { fetchTaskDiff, isDiffCapPark, reviewGate, type ReviewClosure } from "../../src/gates/review.js";
import { captureBaseline } from "../../src/gates/baseline.js";
import { runGates, runStartDataFixtures } from "../../src/gates/run-gates.js";
import { validateGraph } from "../../src/graph/schema.js";
import { resetSpawnForTests, setSpawnForTests } from "../../src/run/git.js";
import { INERT_HOOKS_PATH } from "../../src/run/git-trust.js";
import { Journal } from "../../src/run/journal.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// Queue row 575: the closed DATA FIXTURE class rule, measured once against the task base.
const GLOBS = ["tests/fixtures/**/*.json"];
const FIXTURE = "tests/fixtures/recorded/run-8410.json";
const recorded = (rows: number, tag = "v") =>
  `${JSON.stringify({ rows: Array.from({ length: rows }, (_, i) => ({ i, value: tag.repeat(60) })) }, null, 1)}\n`;

const head = (repo: string) => execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
function commit(repo: string, files: Record<string, string | null>, message: string): string {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) { rmSync(join(repo, path)); continue; }
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  execSync(`git add -A && git commit --no-gpg-sign -q -m ${message}`, { cwd: repo });
  return head(repo);
}

const CHANNELS = [
  { adapter: "fake", vendor: "a", model: "fake-1", channel: "sub" as const, tier: "frontier" as const },
  { adapter: "fake", vendor: "b", model: "fake-2", channel: "api" as const, tier: "frontier" as const },
];
const AUTHOR = { adapter: "fake", model: "fake-1", channel: "sub" as const, tier: "frontier" as const };
const reviewTask = validateGraph({
  version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
  tasks: [{ id: "T1", title: "fixture", goal: "g", shape: "implement", complexity: 9, acceptance: ["ok"] }],
}).tasks[0]!;
const judgeTask = validateGraph({
  version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
  tasks: [{ id: "T1", title: "fixture", goal: "g", shape: "docs", complexity: 3, acceptance: ["fixture ok"] }],
}).tasks[0]!;

function counted(script: Record<string, unknown>): { fake: FakeAdapter; calls: () => number; prompts: string[] } {
  const p = join(makeTestTempDir("df-"), "s.json");
  writeFileSync(p, JSON.stringify({ tasks: {}, ...script }));
  const fake = new FakeAdapter(p);
  const prompts: string[] = [];
  const cmd = fake.headlessCommand.bind(fake);
  // the prompt file is written before the command is built: this is the exact text the seat reads
  fake.headlessCommand = (promptFile, model) => { prompts.push(readFileSync(promptFile, "utf8")); return cmd(promptFile, model); };
  return { fake, calls: () => prompts.length, prompts };
}
function cfgWith(diffCap: number, dataFixtures?: string[]) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.judge.adapter = "fake";
  cfg.gates.diffCap = diffCap;
  if (dataFixtures) cfg.gates.dataFixtures = dataFixtures;
  return cfg;
}
const citable = (prompt: string) => new Map(prompt.split("\n").flatMap((line) => {
  try { const row = JSON.parse(line) as { path?: unknown; lines?: unknown }; return typeof row.path === "string" ? [[row.path, row.lines] as const] : []; } catch { return []; }
}));
const receipts = (diff: string) => diff.split("\n").filter((line) => line.startsWith("set aside: data fixture "));

function fixtureRepo(path = FIXTURE, content = recorded(2000)) {
  const repo = makeRepo({ "src/a.ts": "export const a = 1;\n" });
  const base = head(repo);
  commit(repo, { [path]: content, "src/a.ts": "export const a = 2;\n" }, "fixture");
  return { repo, base, content };
}

function closeReview(repo: string, base: string, reviewedCommit: string, seat: FakeAdapter, cap: number) {
  const closure: ReviewClosure = { reviewer: "fake:fake-2", verdictLine: 1, subject: "fixture", reviewedCommit, findings: [] };
  return reviewGate(reviewTask, repo, base, AUTHOR, CHANNELS, [seat], cfgWith(cap, GLOBS),
    undefined, undefined, undefined, undefined, undefined, [], [], [], undefined, [], undefined, { closure });
}

describe("data fixture class (queue row 575)", () => {
  test("a new JSON file in a dedicated fixture directory under a declared glob reaches review with its bytes on the capture cap and one citable receipt", async () => {
    const { repo, base, content } = fixtureRepo();
    const measured = await fetchTaskDiff(repo, base, [], "HEAD", { globs: GLOBS });
    const fixture = measured.classifications.filter((row) => row.reason === "data-fixture");
    expect(fixture).toHaveLength(1);
    expect(fixture[0]).toMatchObject({ paths: [FIXTURE], kind: "capture", dataFixtureGlob: GLOBS[0] });
    expect(measured.captureBytes).toBe(Buffer.byteLength(content));
    expect(measured.logicBytes).toBeLessThan(2000);
    const lines = receipts(measured.full);
    expect(lines).toEqual([
      `set aside: data fixture "${FIXTURE}" — ${fixture[0]!.captureBytes} bytes withheld (declared by gates.dataFixtures "${GLOBS[0]}")`,
    ]);
    expect(setAsideReceiptPath(lines[0]!)).toBe(FIXTURE);
    expect(measured.full).not.toContain('"value"');

    const cap = 10_000; // far below the fixture, far above the remaining logic
    const declared = counted({ review: { approve: true, issues: [] } });
    const r = await reviewGate(reviewTask, repo, base, AUTHOR, CHANNELS, [declared.fake], cfgWith(cap, GLOBS));
    expect(isDiffCapPark(r)).toBe(false);
    expect(declared.calls()).toBe(1);
    // the reviewer's actual prompt carries exactly that one receipt and none of the fixture's bytes
    expect(receipts(declared.prompts[0]!)).toEqual(lines);
    expect(declared.prompts[0]).not.toContain('"value"');
    // control: the same diff with no declared glob is logic and trips the logic cap before any seat.
    const undeclared = counted({ review: { approve: true, issues: [] } });
    const control = await reviewGate(reviewTask, repo, base, AUTHOR, CHANNELS, [undeclared.fake], cfgWith(cap));
    expect(isDiffCapPark(control)).toBe(true);
    expect(undeclared.calls()).toBe(0);
  });

  test("the same bytes outside a dedicated fixture directory and a declared package or tool configuration file stay logic", async () => {
    const content = recorded(200);
    const everything = ["**/*.json"];
    for (const path of [
      "data/recorded/run-8410.json", "fixtures/run-8410.json", "src/fixtures/run-8410.json",
      "tests/fixtures/package.json", "tests/fixtures/tsconfig.json", "tests/__fixtures__/.eslintrc.json",
      "tests/fixtures/recorded/run-8410.jsonl", "tests/fixtures/cockpit/anchors/a.json",
    ]) {
      const { repo, base } = fixtureRepo(path, content);
      const measured = await fetchTaskDiff(repo, base, [], "HEAD", { globs: [...everything, "**/*.jsonl"] });
      expect(measured.captureBytes, path).toBe(0);
      expect(receipts(measured.full), path).toEqual([]);
      expect(measured.classifications.every((row) => row.kind === "logic"), path).toBe(true);
    }
    // byte-identical JSON inside an eligible directory with NO matching glob is logic
    const eligible = fixtureRepo(FIXTURE, content);
    const noGlob = await fetchTaskDiff(eligible.repo, eligible.base, [], "HEAD", { globs: ["tests/other/**"] });
    expect(noGlob.captureBytes).toBe(0);
    // malformed JSON under a matching glob is logic
    const malformed = fixtureRepo(FIXTURE, `${content}{not json\n`);
    const bad = await fetchTaskDiff(malformed.repo, malformed.base, [], "HEAD", { globs: GLOBS });
    expect(bad.captureBytes).toBe(0);
    expect(receipts(bad.full)).toEqual([]);
  });

  test("a fixture that already exists at the task base stays logic when a review closure round modifies it", async () => {
    const repo = makeRepo({ [FIXTURE]: recorded(300, "a"), "src/a.ts": "export const a = 1;\n" });
    const base = head(repo);
    const reviewed = commit(repo, { [FIXTURE]: null, "src/a.ts": "export const a = 2;\n" }, "reviewed");
    commit(repo, { [FIXTURE]: recorded(300, "b") }, "closure");
    // the closure delta sees an added file; only the task base decides newness.
    const looksNew = await fetchTaskDiff(repo, reviewed, [], "HEAD", { globs: GLOBS });
    expect(looksNew.classifications.some((row) => row.reason === "data-fixture")).toBe(true);
    const full = await fetchTaskDiff(repo, base, [], "HEAD", { globs: GLOBS, reviewedCommit: reviewed });
    const incremental = full.incremental!;
    for (const measured of [full, incremental]) {
      expect(measured.captureBytes).toBe(0);
      expect(receipts(measured.full)).toEqual([]);
    }
    // the review closure round charges both ranges as logic: it parks on the logic cap before any seat.
    const seat = counted({ review: { approve: true, issues: [] } });
    const cap = incremental.logicBytes + full.logicBytes - 1;
    const r = await closeReview(repo, base, reviewed, seat.fake, cap);
    expect(isDiffCapPark(r)).toBe(true);
    expect(r.meta).toMatchObject({ measuredBytes: incremental.logicBytes + full.logicBytes, permittedBytes: cap });
    expect(seat.calls()).toBe(0);
    await closeReview(repo, base, reviewed, seat.fake, cap + 1);
    expect(seat.prompts[0]).toContain('"value"');
    expect(receipts(seat.prompts[0]!)).toEqual([]);
  });

  test("acceptance measures a declared data fixture exactly as review does", async () => {
    const { repo, base } = fixtureRepo();
    const measured = await fetchTaskDiff(repo, base, [], "HEAD", { globs: GLOBS });
    const cap = measured.logicBytes - 1;
    const judge = counted({ judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "receipt", evidence: { path: FIXTURE, line: 0 } }] } });
    const acc = await acceptanceGate(judgeTask, repo, base, { adapter: judge.fake, model: "fake-1" }, undefined,
      { diffCap: cap, dataFixtures: GLOBS });
    const seat = counted({ review: { approve: true, issues: [] } });
    const rev = await reviewGate(reviewTask, repo, base, AUTHOR, CHANNELS, [seat.fake], cfgWith(cap, GLOBS));
    for (const r of [acc, rev]) {
      expect(isDiffCapPark(r)).toBe(true);
      expect(r.meta).toMatchObject({ measuredBytes: measured.logicBytes, permittedBytes: cap });
    }
    expect(judge.calls() + seat.calls()).toBe(0);
    // at the remaining logic both dispatch, though the fixture alone is far over the logic cap.
    const accAt = await acceptanceGate(judgeTask, repo, base, { adapter: judge.fake, model: "fake-1" }, undefined,
      { diffCap: measured.logicBytes, dataFixtures: GLOBS });
    expect(isDiffCapPark(accAt)).toBe(false);
    expect(accAt.pass, accAt.details).toBe(true);
    expect(judge.calls()).toBe(1);
    const revAt = await reviewGate(reviewTask, repo, base, AUTHOR, CHANNELS, [seat.fake], cfgWith(measured.logicBytes, GLOBS));
    expect(isDiffCapPark(revAt)).toBe(false);
    // both seats read the same one receipt; the judge may cite the fixture at line 0 and nowhere else
    const receipt = receipts(measured.full);
    expect(receipt).toHaveLength(1);
    expect(receipts(judge.prompts[0]!)).toEqual(receipt);
    expect(receipts(seat.prompts[0]!)).toEqual(receipt);
    expect(citable(judge.prompts[0]!).get(FIXTURE)).toEqual([0]);
    expect(judge.prompts[0]).not.toContain('"value"');
  });

  test("a declared data fixture over the capture cap fails the gate on the diff cap", async () => {
    const cap = 1000;
    const { repo, base } = fixtureRepo(FIXTURE, recorded(12_000));
    const measured = await fetchTaskDiff(repo, base, [], "HEAD", { globs: GLOBS });
    expect(measured.captureBytes).toBeGreaterThan(captureDiffCapFor(cap));
    expect(measured.logicBytes).toBeLessThanOrEqual(cap);
    const judge = counted({ pass: true, criteria: [] });
    const seat = counted({ review: { approve: true, issues: [] } });
    const acc = await acceptanceGate(judgeTask, repo, base, { adapter: judge.fake, model: "fake-1" }, undefined,
      { diffCap: cap, dataFixtures: GLOBS });
    const rev = await reviewGate(reviewTask, repo, base, AUTHOR, CHANNELS, [seat.fake], cfgWith(cap, GLOBS));
    for (const r of [acc, rev]) {
      expect(isDiffCapPark(r)).toBe(true);
      expect(r.details).toContain(`capture cap (${measured.captureBytes} > ${captureDiffCapFor(cap)})`);
    }
    expect(judge.calls() + seat.calls()).toBe(0);
  });

  test("exact blob moves stay logic, and edited moves follow the object rule under every rename limit", async () => {
    const one = recorded(200, "a");
    const two = recorded(200, "b");
    const repo = makeRepo({ "one.txt": one, "two.txt": two });
    const base = head(repo);
    const exact = "tests/fixtures/exact.json";
    const edited = ["tests/fixtures/one.json", "tests/fixtures/two.json"];
    commit(repo, {
      "one.txt": null, "two.txt": null, [exact]: one,
      [edited[0]!]: one.replace('"i": 0,', '"i": -1,'),
      [edited[1]!]: two.replace('"i": 0,', '"i": -1,'),
    }, "moves");
    for (const settings of [["true", "1"], ["true", "0"], ["false", "1"]]) {
      execFileSync("git", ["config", "diff.renames", settings[0]!], { cwd: repo });
      execFileSync("git", ["config", "diff.renameLimit", settings[1]!], { cwd: repo });
      const measured = await fetchTaskDiff(repo, base, [exact], "HEAD", { globs: GLOBS });
      expect(receipts(measured.full).map(setAsideReceiptPath)).toEqual(edited);
      expect(measured.classifications.find((row) => row.paths.includes(exact))?.kind).toBe("logic");
      expect(measured.captureBytes).toBe(Buffer.byteLength(one) + Buffer.byteLength(two) + 2);
    }

    // One separate exact move, with no similarity heuristic needed and no edited additions in the range.
    const pure = makeRepo({ "move.txt": one });
    const pureBase = head(pure);
    commit(pure, { "move.txt": null, [exact]: one }, "pure-move");
    execFileSync("git", ["config", "diff.renames", "false"], { cwd: pure });
    const measured = await fetchTaskDiff(pure, pureBase, [], "HEAD", { globs: GLOBS });
    expect(measured.captureBytes).toBe(0);
    expect(receipts(measured.full)).toEqual([]);
  });

  test("a closure move of a blob from the reviewed tree stays logic while a new regular blob qualifies", async () => {
    const rows = recorded(200);
    const repo = makeRepo({ "source.ts": "export {};\n" });
    const base = head(repo);
    mkdirSync(dirname(join(repo, FIXTURE)), { recursive: true });
    symlinkSync("../../../source.ts", join(repo, FIXTURE));
    const reviewedCommit = commit(repo, { "temp.txt": rows }, "reviewed");
    const moved = "tests/fixtures/moved.json";
    rmSync(join(repo, FIXTURE));
    commit(repo, { "temp.txt": null, [moved]: rows, [FIXTURE]: "[]" }, "closure");
    const measured = await fetchTaskDiff(repo, base, [], "HEAD", { globs: GLOBS, reviewedCommit });
    expect(receipts(measured.full).map(setAsideReceiptPath)).toEqual([FIXTURE]);
    expect(measured.captureBytes).toBe(2);
    expect(measured.classifications.find((row) => row.paths.includes(moved))?.kind).toBe("logic");
    const seat = counted({ review: { approve: true, issues: [] } });
    await closeReview(repo, base, reviewedCommit, seat.fake, 60_000);
    expect(receipts(seat.prompts[0]!).map(setAsideReceiptPath)).toEqual([FIXTURE]);
    expect(seat.prompts[0]).toContain('"value"');
    const judge = counted({ judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "receipt", evidence: { path: FIXTURE, line: 0 } }] } });
    const acc = await acceptanceGate(judgeTask, repo, base, { adapter: judge.fake, model: "fake-1" }, undefined,
      { dataFixtures: GLOBS, reviewedCommit });
    expect(acc.pass, acc.details).toBe(true);
    expect(receipts(judge.prompts[0]!)).toEqual(receipts(seat.prompts[0]!));
  });

  test("the closed configuration boundary uses names and locations across a bounded fixture matrix", async () => {
    const rows = JSON.parse(recorded(200)).rows;
    const data = JSON.stringify({ files: ["one.txt"], rows });
    const compiler = "tests/fixtures/compiler.json";
    const cases = [
      ["tests/fixtures/.vscode/settings.json", data, false],
      ["tests/fixtures/.recordings/bytes.json", data, false],
      ["tests/fixtures/.recorded.json", data, false],
      ["tests/fixtures/tsconfig.json", data, false],
      ["tests/fixtures/sub/jsconfig.build.json", data, false],
      ["tests/fixtures/package-lock.json", data, false],
      ["tests/fixtures/eslint.config.json", data, false],
      ["tests/fixtures/toolrc.json", data, false],
      ["tests/fixtures/manifest.json", data, true],
      ["tests/fixtures/empty.json", "{}", true],
      ["tests/fixtures/response.json", JSON.stringify({ $schema: "https://example.test/rows.json", rows }), true],
      ["tests/fixtures/recordings/.github/actions/local/tests/fixtures/response.json", data, true],
      [" packages/tests/fixtures/response.json", data, false],
      ["tests/fixtures/sub /response.json", data, false],
      [compiler, '{"$schema":"https://json.schemastore.org/tsconfig","display":"Recorded compiler input"}', true],
    ] as const;
    const repo = makeRepo({ "tests/fixtures/source.ts": "export const source = 1;\n" });
    const base = head(repo);
    commit(repo, Object.fromEntries(cases.map(([path, content]) => [path, content])), "config-boundary");
    const measured = await fetchTaskDiff(repo, base, [], "HEAD", { globs: ["**/fixtures/**"] });
    const found = new Set(receipts(measured.full).map(setAsideReceiptPath));
    for (const [path, , fixture] of cases) {
      expect(found.has(path), path).toBe(fixture);
      expect(measured.classifications.find((row) => row.paths.includes(path))?.kind, path).toBe(fixture ? "capture" : "logic");
    }
    expect(measured.captureBytes).toBe(cases.reduce((sum, [, content, fixture]) => sum + (fixture ? Buffer.byteLength(content) : 0), 0));

    // R199 leaves an explicit tool input to the declarer. This otherwise ordinary name is really usable by tsc.
    const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    execFileSync(process.execPath, [tsc, "-p", compiler], { cwd: repo });
    expect(existsSync(join(repo, "tests/fixtures/source.js"))).toBe(true);
  });

  test("over-cap JSON is charged at object size under binary names, text converters and Git patch settings", async () => {
    const big = JSON.stringify("x".repeat(1_100_000));
    const globs = ["tests/fixtures/**"];
    const setups: [string, Record<string, string>, string[][]][] = [
      ["one and two.json", { ".gitattributes": "*.json -diff\n" }, []],
      ["next\u2028line.json", { ".gitattributes": "*.json -diff\n" }, [["core.quotePath", "false"], ["diff.noprefix", "true"]]],
      ["sub\u2029dir/recording.json", { ".gitattributes": "*.json -diff\n" }, []],
      ["bad-textconv.json", { ".gitattributes": "*.json diff=bad\n" }, [["diff.bad.textconv", "false"]]],
      ["empty-textconv.json", { ".gitattributes": "*.json diff=empty\n" }, [["diff.empty.textconv", "true"]]],
      ["tracked-head.json", { ".gitattributes": "*.json -diff\n", HEAD: "not a ref\n" }, []],
      ["external.json", {}, [["diff.external", "true"]]],
    ];
    for (const [name, files, config] of setups) {
      const repo = makeRepo({ ...files, "src/a.ts": "export const a = 1;\n" });
      for (const pair of config) execFileSync("git", ["config", ...pair], { cwd: repo });
      const base = head(repo);
      const path = "tests/fixtures/" + name;
      commit(repo, { [path]: big }, "fixture");
      const measured = await fetchTaskDiff(repo, base, [], "HEAD", { globs });
      expect(measured.captureBytes, name).toBe(Buffer.byteLength(big));
      expect(receipts(measured.full).map(setAsideReceiptPath), name).toEqual([path]);
      expect(measured.full, name).not.toContain("Binary files");
      const seat = counted({ review: { approve: true, issues: [] } });
      const rev = await reviewGate(reviewTask, repo, base, AUTHOR, CHANNELS, [seat.fake], cfgWith(1000, globs));
      expect(isDiffCapPark(rev), name).toBe(true);
      expect(rev.meta, name).toMatchObject({ measuredBytes: Buffer.byteLength(big), permittedBytes: captureDiffCapFor(1000) });
      expect(seat.calls(), name).toBe(0);
    }
  });

  test("JSON receipt quoting keeps the whole path for the acceptance citation", async () => {
    const path = 'tests/fixtures/actual "quote" — 123 bytes withheld\u2028and more.json';
    const { repo, base } = fixtureRepo(path, recorded(200));
    const judge = counted({ judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "receipt", evidence: { path, line: 0 } }] } });
    const result = await acceptanceGate(judgeTask, repo, base, { adapter: judge.fake, model: "fake-1" }, undefined,
      { diffCap: 60_000, dataFixtures: GLOBS });
    expect(result.pass, result.details).toBe(true);
    expect(receipts(judge.prompts[0]!).map(setAsideReceiptPath)).toEqual([path]);
    expect(citable(judge.prompts[0]!).get(path)).toEqual([0]);
  });

  test("the valid UTF-8 path keeps its receipt and charge beside a byte-invalid path with the same blob", async () => {
    const repo = makeRepo({ "src/a.ts": "export const a = 1;\n" });
    const base = head(repo);
    const content = recorded(200);
    const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, input: content, encoding: "utf8" }).trim();
    const prefix = Buffer.from("100644 " + oid + "\ttests/fixtures/a");
    const path = "tests/fixtures/a\uFFFD.json";
    const raw = Buffer.concat([prefix, Buffer.from([0xff]), Buffer.from(".json\0")]);
    const valid = Buffer.from("100644 " + oid + "\t" + path + "\0");
    execFileSync("git", ["update-index", "-z", "--index-info"], { cwd: repo, input: Buffer.concat([raw, valid]) });
    execSync("git commit --no-gpg-sign -q -m names", { cwd: repo });
    const measured = await fetchTaskDiff(repo, base, [], "HEAD", { globs: GLOBS });
    expect(receipts(measured.full).map(setAsideReceiptPath)).toEqual([path]);
    expect(measured.captureBytes).toBe(Buffer.byteLength(content));
    expect(measured.full).toContain('"value"'); // the undecodable path still supplies its logic hunk
    const judge = counted({ judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "receipt", evidence: { path, line: 0 } }] } });
    const result = await acceptanceGate(judgeTask, repo, base, { adapter: judge.fake, model: "fake-1" }, undefined,
      { dataFixtures: GLOBS });
    expect(result.pass, result.details).toBe(true);
    expect(citable(judge.prompts[0]!).get(path)).toEqual([0]);
  });

  test("acceptance and review both apply the capture cap to an operator-allowed scope deviation", async () => {
    const { repo, base, content } = fixtureRepo(FIXTURE, JSON.stringify("x".repeat(1_100_000)));
    const cfg = cfgWith(1000, GLOBS);
    cfg.scope = { allowDeviations: GLOBS };
    const task = { ...reviewTask, files: ["src/a.ts"], gates: ["scope", "acceptance", "review"] as const };
    const journal = Journal.create(repo, "run-20261128-220132-0000000000010248");
    journal.append("run-start", undefined, { effectivePolicy: { config: cfg } });
    const seats = counted({ review: { approve: true, issues: [] } });
    const { results } = await runGates({ ...task, gates: [...task.gates] }, {
      worktree: repo, baseRef: base, author: AUTHOR, result: { ok: true, summary: "", deviations: [], raw: "" },
      commands: {}, baseline: await captureBaseline(repo, {}), channels: CHANNELS, adapters: [seats.fake], cfg,
      artifactDir: journal.dir,
    });
    expect(results.find((row) => row.gate === "scope")).toMatchObject({ pass: true, details: expect.stringContaining(FIXTURE) });
    for (const gate of ["acceptance", "review"]) {
      const row = results.find((r) => r.gate === gate)!;
      expect(isDiffCapPark(row), gate).toBe(true);
      expect(row.meta, gate).toMatchObject({ measuredBytes: Buffer.byteLength(content), permittedBytes: captureDiffCapFor(1000) });
    }
    expect(seats.calls()).toBe(0);
  });

  test("a one-character closure edit charges the whole task-base fixture once and emits one receipt", async () => {
    const content = JSON.stringify("x".repeat(636_027));
    const { repo, base } = fixtureRepo(FIXTURE, content);
    const reviewed = head(repo);
    const updated = content.replace("x", "y");
    commit(repo, { [FIXTURE]: updated }, "closure-edit");
    const measured = await fetchTaskDiff(repo, base, [], "HEAD", { globs: GLOBS, reviewedCommit: reviewed });
    expect(measured.captureBytes).toBe(Buffer.byteLength(updated));
    expect(measured.incremental?.captureBytes).toBe(0);
    const seat = counted({ review: { approve: true, issues: [] } });
    const r = await closeReview(repo, base, reviewed, seat.fake, 1000);
    expect(isDiffCapPark(r)).toBe(false);
    expect(seat.calls()).toBe(1);
    expect(receipts(seat.prompts[0]!)).toEqual(receipts(measured.full));
    expect(receipts(seat.prompts[0]!).map(setAsideReceiptPath)).toEqual([FIXTURE]);
  });

  test("review holds full commit ids when HEAD advances between the two tree reads", async () => {
    const { repo, base, content } = fixtureRepo();
    const pinned = head(repo);
    const advanced = commit(repo, { [FIXTURE]: "invalid json\n" }, "advanced");
    execFileSync("git", ["update-ref", "HEAD", pinned, advanced], { cwd: repo });
    const treeReads: string[] = [];
    const patchReads: string[] = [];
    setSpawnForTests(((file: string, args: readonly string[], opts: SpawnOptions) => {
      const command = [file, ...args].join(" ");
      if (command.includes(" ls-tree ")) {
        treeReads.push(command);
        if (treeReads.length === 2) execFileSync("git", ["update-ref", "HEAD", advanced, pinned], { cwd: repo });
      }
      if (command.includes(" diff ") && command.includes("--full-index")) patchReads.push(command);
      return spawn(file, args, opts);
    }) as typeof spawn);
    const seat = counted({ review: { approve: true, issues: [] } });
    try {
      const result = await reviewGate(reviewTask, repo, base, AUTHOR, CHANNELS, [seat.fake], cfgWith(10_000, GLOBS));
      expect(isDiffCapPark(result)).toBe(false);
    } finally {
      resetSpawnForTests();
    }
    expect(head(repo)).toBe(advanced);
    expect(treeReads).toHaveLength(2);
    expect(treeReads.join("\n")).toContain(base);
    expect(treeReads.join("\n")).toContain(pinned);
    expect(patchReads).toHaveLength(2);
    for (const patch of patchReads) expect(patch).toContain(base + ".." + pinned);
    expect(receipts(seat.prompts[0]!)).toEqual([
      'set aside: data fixture "' + FIXTURE + '" — ' + Buffer.byteLength(content)
      + ' bytes withheld (declared by gates.dataFixtures "' + GLOBS[0] + '")',
    ]);
  });

  test("32 distinct fixtures are measured by one blob size batch and one content batch", async () => {
    const repo = makeRepo({ "src/a.ts": "export const a = 1;\n" });
    const base = head(repo);
    const files = Object.fromEntries(Array.from({ length: 32 }, (_, i) =>
      ["tests/fixtures/f" + i + ".json", JSON.stringify({ i, rows: ["x".repeat(35_000)] })]));
    commit(repo, files, "many");
    const objects: string[] = [];
    const treeReads: string[] = [];
    setSpawnForTests(((file: string, args: readonly string[], opts: SpawnOptions) => {
      const command = [file, ...args].join(" ");
      const reads = command.includes(" cat-file ") ? objects : command.includes(" ls-tree ") ? treeReads : undefined;
      if (reads) {
        reads.push(command);
        expect(opts.env?.GIT_CONFIG_PARAMETERS, command).toContain(`'core.fsmonitor=false' 'core.hooksPath=${INERT_HOOKS_PATH}'`);
      }
      return spawn(file, args, opts);
    }) as typeof spawn);
    try {
      const measured = await fetchTaskDiff(repo, base, [], "HEAD", { globs: GLOBS });
      expect(new Set(receipts(measured.full).map(setAsideReceiptPath))).toEqual(new Set(Object.keys(files)));
      expect(measured.captureBytes).toBe(Object.values(files).reduce((sum, blob) => sum + Buffer.byteLength(blob), 0));
    } finally {
      resetSpawnForTests();
    }
    expect(treeReads).toHaveLength(2);
    expect(objects).toHaveLength(2);
    expect(objects[0]).toContain("cat-file --batch-check <");
    expect(objects[1]).toContain("cat-file --batch <");
  });

  test("an unreadable run-start glob invalidates all fixture declarations", async () => {
    const { repo, base } = fixtureRepo();
    const journal = Journal.create(makeTestTempDir("policy-"), "run-20261128-220132-0000000000010248");
    const badGlob = "tests/fixtures/unreadable-byte.json";
    journal.append("run-start", undefined, { effectivePolicy: { config: { gates: { dataFixtures: [badGlob, ...GLOBS] } } } });
    const path = join(journal.dir, "journal.jsonl");
    const raw = readFileSync(path);
    const index = raw.indexOf(badGlob);
    expect(index).toBeGreaterThan(0);
    raw[index] = 0xff;
    writeFileSync(path, raw);

    const globs = runStartDataFixtures({ artifactDir: journal.dir });
    expect(globs).toEqual([]);
    const measured = await fetchTaskDiff(repo, base, [], "HEAD", { globs });
    expect(measured.captureBytes).toBe(0);
    expect(receipts(measured.full)).toEqual([]);
  });

  test("the original journal alone supplies declarations across resume and a separate verification artifact directory", async () => {
    const start = (dataFixtures: unknown) => {
      const journal = Journal.create(makeTestTempDir("policy-"), "run-20261128-220132-0000000000010248");
      journal.append("run-start", undefined, { effectivePolicy: { config: { gates: { dataFixtures } } } });
      journal.append("run-resume", undefined, { effectivePolicy: { config: { gates: { dataFixtures: GLOBS } } } });
      return journal.dir;
    };
    const { repo, base } = fixtureRepo();
    const measured = await fetchTaskDiff(repo, base, [], "HEAD", { globs: GLOBS });
    const cap = measured.logicBytes;
    const baseline = await captureBaseline(repo, {});
    const round = async (context: { artifactDir?: string; runJournalDir?: string; verificationScope?: "standalone" }, reloaded?: string[]) => {
      const seats = counted({
        judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok", evidence: { path: FIXTURE, line: 0 } }] },
        review: { approve: true, issues: [] },
      });
      const { results } = await runGates({ ...reviewTask, gates: ["acceptance", "review"] }, {
        worktree: repo, baseRef: base, author: AUTHOR, result: { ok: true, summary: "", deviations: [], raw: "" },
        commands: {}, baseline, channels: CHANNELS, adapters: [seats.fake], cfg: cfgWith(cap, reloaded), ...context,
      });
      return { results, prompts: seats.prompts };
    };

    const original = start(GLOBS);
    for (const keep of [
      await round({ artifactDir: original }),
      await round({ runJournalDir: original, artifactDir: makeTestTempDir("verify-"), verificationScope: "standalone" }),
    ]) {
      const acceptance = keep.results.find((row) => row.gate === "acceptance");
      expect(acceptance?.pass, acceptance?.details).toBe(true);
      expect(keep.results.find((row) => row.gate === "review")?.pass).toBe(true);
      expect(keep.prompts).toHaveLength(2);
      for (const prompt of keep.prompts) expect(receipts(prompt)).toEqual(receipts(measured.full));
    }

    const masks = ["tests/fixtures/token=sample-recording.json", "tests/fixtures/[REDACTED]/recording.json"];
    for (const recorded of [undefined, [0, ...GLOBS], [masks[0], ...GLOBS], [masks[1], ...GLOBS]]) {
      const dir = start(recorded);
      expect(runStartDataFixtures({ artifactDir: dir })).toEqual([]);
      const blocked = await round({ artifactDir: dir }, [...masks, ...GLOBS]);
      expect(blocked.results).toHaveLength(2);
      expect(blocked.results.every(isDiffCapPark)).toBe(true);
      expect(blocked.prompts).toEqual([]);
    }
    const masked = start([masks[0], ...GLOBS]);
    const collision = start(["tests/fixtures/token=replacement-recording.json", ...GLOBS]);
    const snapshot = (dir: string) => readFileSync(join(dir, "journal.jsonl"), "utf8").split("\n").map((line) => line && JSON.parse(line).data);
    expect(snapshot(masked)).toEqual(snapshot(collision));
    expect(runStartDataFixtures({ artifactDir: masked })).toEqual([]);
    const standalone = await round({ artifactDir: original, verificationScope: "standalone" }, GLOBS);
    expect(standalone.results).toHaveLength(2);
    expect(standalone.results.every(isDiffCapPark)).toBe(true);
    expect(standalone.prompts).toEqual([]);
  });
});
