import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { gradePromise } from "../../scripts/ci/promise.js";
import { ownedFailures, runOwned } from "../helpers/owned-process.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

const ROOT = join(import.meta.dirname, "../..");
const HISTORICAL_RUN = "run-20261124-170045-0000000000008044";
const RUN = "run-promise";
const TASK = "T10";
const HEAD = "a".repeat(40);
const NONCE = "suite-final";
const START = 1_000;
const LIMIT = 25 * 60_000;
const FILE = "tests/first.test.ts";
const TAIL = "tests/tail.test.ts";
const TS = "2026-11-25T12:00:00.000Z";

function receipt(nonce: string, exitCode = 0) {
  return {
    invocationId: nonce, nonce, subject: { runId: RUN, taskId: TASK, attempt: 1, gate: "test", subjectCommit: HEAD },
    termination: { kind: "exit", exitCode },
  };
}

function phase(name: string, nonce: string, startedAt: number, endedAt: number, parentNonce?: string) {
  const discovery = name.endsWith("discovery");
  return {
    phase: name, nonce: discovery ? `${nonce}-listing` : nonce, parentNonce,
    reportPath: discovery ? `listing-${nonce}.json` : `test-manifest-report-${nonce}.json`,
    startedAt, endedAt, state: "completed", outcome: "completed",
  };
}

function report(nonce: string, requested: string[], files: string[], start: number, end: number, exitCode = 0) {
  return {
    nonce, requested,
    started: Object.fromEntries(files.map(file => [file, start])),
    completed: Object.fromEntries(files.map(file => [file, { at: end - 1, status: "passed" }])),
    duplicateCompletions: [] as string[],
    certificate: { at: end, exitCode } as { at: number; exitCode: number } | undefined,
  };
}

function fixture(wallMs = LIMIT) {
  const dir = join(makeTestTempDir("promise-"), RUN);
  mkdirSync(dir);
  const before = join(dir, "before.json");
  const initial = { event: "run-start", ts: TS, data: { environment: { cores: 12, forkCap: 6 } } };
  const data = {
    gate: "test", pass: true, commit: "subject-digest", subjectHead: HEAD, attempt: 1, nonce: NONCE,
    selectedTests: undefined as string[] | undefined, selectionDecision: { scope: "full" } as { scope: string } | undefined,
    fullSuite: undefined as boolean | undefined,
    testExecution: "executed", reused: undefined as true | undefined,
    capacity: { cores: 12, forkCap: 6 }, capacityStamp: undefined as unknown, load1Start: 5,
    evidenceReceipt: receipt(NONCE), evidenceReceipts: [receipt(NONCE)],
  };
  const row = { event: "gate-result", ts: TS, taskId: TASK, data };
  const expected: { nonce: string; files: string[]; firstNonce?: string } = { nonce: NONCE, files: [FILE] };
  const final = report(NONCE, [FILE], [FILE], START, START + wallMs);
  const job = {
    version: 1, subject: { runId: RUN, taskId: TASK, attempt: 1, commit: HEAD },
    state: "completed", admittedAt: 900, repositoryAdmittedAt: 900,
    waitingOn: undefined as { pid: number } | undefined,
    phases: [phase("discovery", NONCE, 910, 990), phase("first-pass", NONCE, START, START + wallMs)],
  };
  const write = (file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value) + "\n");
  const writeManifest = (value: typeof expected) => write(`test-manifest-expected-${value.nonce}.json`, value);
  const writeReport = (value: typeof final) => write(`test-manifest-report-${value.nonce}.json`, value);
  const writeRows = (...rows: (typeof row | typeof initial)[]) => writeFileSync(join(dir, "journal.jsonl"),
    rows.map(value => JSON.stringify(value)).join("\n") + "\n");
  const save = (prior: (typeof row)[] = []) => {
    writeRows(initial, ...prior, row);
    writeManifest(expected);
    writeReport(final);
    write(`test-manifest-report-${NONCE}.json.job.json`, job);
  };
  write("before.json", { commands: { test: { fileDurations: [{ file: FILE, durationMs: 60_000 }] } } });
  return {
    row, data, expected, final, job, initial, before, save, writeManifest, writeReport,
    grade: () => gradePromise(dir, TASK, before),
  };
}

test("test: the promise grader reads the committed run 8044 receipt as over at 43.8 minutes from its run-start fork cap stamp and prints the top thirty files with prior and current file minutes", { timeout: 30_000 }, async () => {
  const runDir = join(ROOT, "tests/fixtures/promise", HISTORICAL_RUN);
  const result = await runOwned(process.execPath,
    ["--import", "tsx", "scripts/ci/cli.ts", "promise", runDir, "T6", "--before", join(runDir, "baseline.json")],
    { cwd: ROOT, ms: 20_000, env: { ...process.env, VITEST_MAX_FORKS: "4" } });
  expect(ownedFailures(result, "promise receipt reader"), result.err).toEqual([]);
  expect(result.exitCode, result.err).toBe(1);
  const lines = result.out.trimEnd().split("\n");
  expect(lines[0]).toContain("over — 43.8 minutes wall");
  expect(lines).toContain("Total file-min before 269.14 | after 231.10");
  expect(lines).toContain("Fork cap 6 from run-start.environment (contemporaneous producer stamp)");
  const table = lines.slice(lines.indexOf("before | after | file") + 1, -1);
  expect(table).toHaveLength(30);
  expect(table[0]).toBe("8.57 | 7.25 | tests/run/daemon/harvest.test.ts");
  expect(table.every(line => /^(?:\d+\.\d{2}|n\/a) \| \d+\.\d{2} \| tests\//.test(line))).toBe(true);
  expect(JSON.parse(lines.at(-1)!.replace(/^PROMISE_RECORD /, ""))).toMatchObject({
    grade: "over", runId: HISTORICAL_RUN, taskId: "T6", wallMs: 2_630_689,
    capacity: { forkCap: 6, cores: 18, source: "run-start.environment (contemporaneous producer stamp)" },
    before: { totalMs: 16_148_160 }, after: { totalMs: 13_866_234 },
  });
});

test("test: the promise grader passes a fresh complete cap-six full test ending exactly twenty-five minutes after launch and calls one ending a second later over", () => {
  const exact = fixture();
  // A stamped gate is authoritative even if run-start reported a different cap.
  exact.initial.data.environment.forkCap = 4;
  exact.data.selectionDecision = undefined;
  exact.save();
  expect(exact.grade()).toMatchObject({
    grade: "pass", wallMs: LIMIT, capacity: { forkCap: 6, source: "gate-result.capacity" },
    before: { totalMs: 60_000 }, after: { totalMs: LIMIT - 1 },
  });
  const later = fixture(LIMIT + 1_000);
  later.save();
  const prior = report("prior", [FILE], [FILE], START, START + 61_000);
  writeFileSync(later.before, JSON.stringify(prior));
  expect(later.grade()).toMatchObject({ grade: "over", wallMs: LIMIT + 1_000, before: { totalMs: 60_999 } });
});

test("test: the promise grader answers ungradeable for an ineligible capacity stamp and uses run-start only for a row with no stamp", () => {
  const sample = fixture();
  const combined = sample.data.capacity;
  const phases = [{ phase: "first-pass", nonce: NONCE, capacity: combined }];
  sample.initial.data.environment.forkCap = 4;
  sample.data.capacityStamp = { eligible: true, phases };
  sample.save();
  expect(sample.grade()).toMatchObject({ grade: "pass", capacity: { forkCap: 6, source: "gate-result.capacity" } });

  sample.initial.data.environment.forkCap = 6;
  sample.data.capacityStamp = { eligible: false, phases };
  sample.save();
  expect(sample.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("ineligible capacity stamp") });

  Reflect.deleteProperty(sample.data, "capacity");
  sample.data.capacityStamp = { eligible: true, phases };
  sample.save();
  expect(sample.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("ineligible capacity stamp") });

  sample.data.capacityStamp = undefined;
  sample.save();
  expect(sample.grade()).toMatchObject({ grade: "pass", capacity: { forkCap: 6, source: "run-start.environment (contemporaneous producer stamp)" } });
});

test("test: the promise grader answers ungradeable for a cached verdict, a selected-only row, a fork cap of four or a nonce bound to another row", () => {
  const cached = fixture();
  cached.data.reused = true;
  cached.data.testExecution = "reused";
  cached.save();
  expect(cached.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("cached") });

  const selected = fixture();
  selected.data.selectionDecision = { scope: "selected" };
  selected.save();
  expect(selected.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("full-scope") });
  selected.data.selectionDecision = { scope: "full" };
  selected.data.selectedTests = [FILE];
  selected.save();
  expect(selected.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("full-scope") });

  const capped = fixture();
  capped.data.capacity.forkCap = 4;
  capped.save();
  expect(capped.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("fork cap 4") });

  const copied = fixture();
  copied.save([copied.row]);
  expect(copied.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("another row") });

  const unbound = fixture();
  unbound.data.evidenceReceipt = receipt("elsewhere");
  unbound.save();
  expect(unbound.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("nonce") });
});

test("test: the promise grader answers ungradeable for a launch above half the cores or a recorded lease holder while a completed job without one at exactly half is graded", () => {
  const sample = fixture();
  sample.data.load1Start = 6.01;
  sample.save();
  expect(sample.grade()).toMatchObject({
    grade: "ungradeable", reason: expect.stringContaining("exceeds half"), load1Start: 6.01, load1Limit: 6,
  });
  sample.data.load1Start = 6;
  sample.job.waitingOn = { pid: 123 };
  sample.save();
  expect(sample.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("lease holder"), job: { observedHolder: true } });
  delete sample.job.waitingOn;
  sample.save();
  expect(sample.grade()).toMatchObject({
    grade: "pass", load1Start: 6, load1Limit: 6, job: { state: "completed", admittedAt: 900, observedHolder: false },
  });
});

test("test: the promise grader grades a two-nonce continuation of a full pass after a selected screen against its first-pass expected manifest with each file completed once", () => {
  const sample = fixture();
  const firstNonce = "suite-first";
  const screenNonce = "selected-screen";
  const retryStart = START + 100_000;
  const firstEnd = START + 70_000;
  const terminal = START + LIMIT;
  const screen = { ...sample.row, data: {
    ...sample.data, nonce: screenNonce, selectedTests: [FILE], selectionDecision: { scope: "selected" },
    evidenceReceipt: receipt(screenNonce), evidenceReceipts: [receipt(screenNonce)],
  } };
  sample.data.fullSuite = true;
  sample.data.selectedTests = [FILE];
  sample.data.selectionDecision = { scope: "selected" };
  sample.data.evidenceReceipts.unshift(receipt(firstNonce, 1));
  sample.expected.firstNonce = firstNonce;
  sample.expected.files = [TAIL];
  Object.assign(sample.final, report(NONCE, [TAIL], [TAIL], retryStart, terminal));
  sample.job.phases = [
    phase("discovery", firstNonce, 910, 990), phase("first-pass", firstNonce, START, firstEnd),
    phase("continuation-discovery", NONCE, firstEnd + 1, retryStart - 1, firstNonce),
    phase("continuation", NONCE, retryStart, terminal, firstNonce),
  ];
  sample.save([screen]);
  sample.writeManifest({ nonce: firstNonce, files: [FILE, TAIL] });
  sample.writeReport(report(firstNonce, [FILE, TAIL], [FILE], START, firstEnd, 1));
  expect(sample.grade()).toMatchObject({
    grade: "pass", wallMs: LIMIT, row: { nonce: NONCE, line: 3 },
    phases: [
      { phase: "discovery" }, { phase: "first-pass", nonce: firstNonce, requestedFiles: 2, completedFiles: 1, exitCode: 1 },
      { phase: "continuation-discovery", parentNonce: firstNonce },
      { phase: "continuation", parentNonce: firstNonce, requestedFiles: 1, completedFiles: 1, exitCode: 0 },
    ],
    after: { files: [{ file: TAIL, durationMs: 1_399_999 }, { file: FILE, durationMs: 69_999 }] },
  });

  sample.job.phases[3]!.parentNonce = screenNonce;
  sample.save([screen]);
  expect(sample.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("phase chain") });

  sample.job.phases[3]!.parentNonce = firstNonce;
  sample.save([screen]);
  sample.writeManifest({ nonce: firstNonce, files: [FILE, TAIL, "tests/missing.test.ts"] });
  expect(sample.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("expected manifest") });
  sample.writeManifest({ nonce: firstNonce, files: [FILE, TAIL] });

  sample.writeReport(report(firstNonce, [FILE, TAIL], [FILE, TAIL], START, firstEnd, 1));
  expect(sample.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("duplicate completion across phases") });
});

test("test: the promise grader answers ungradeable for a wrong measured head, a missing terminal certificate or a duplicate completion", () => {
  const wrongHead = fixture();
  wrongHead.job.subject.commit = "b".repeat(40);
  wrongHead.save();
  expect(wrongHead.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("measured head") });
  wrongHead.job.subject.commit = HEAD;
  wrongHead.data.evidenceReceipt.subject.subjectCommit = "b".repeat(40);
  wrongHead.save();
  expect(wrongHead.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("subject commit") });

  const missing = fixture();
  missing.final.certificate = undefined;
  missing.save();
  expect(missing.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("terminal certificate") });

  const duplicate = fixture();
  duplicate.final.duplicateCompletions.push(FILE);
  duplicate.save();
  expect(duplicate.grade()).toMatchObject({ grade: "ungradeable", reason: expect.stringContaining("duplicate completion") });
});
