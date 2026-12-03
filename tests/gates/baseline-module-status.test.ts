import { join } from "node:path";
import { expect, test } from "vitest";
import { captureBaseline, type BaselineCommand, type BaselineFileDuration } from "../../src/gates/baseline.js";
import { classifyTestCost, persistTestCost, readPersistedTestCost, type TestCostRow } from "../../src/gates/test-cost.js";
import { readTestReport } from "../../src/gates/test-manifest.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

const passing = { file: "shared.test.ts", project: "run", durationMs: 5, status: "passed" } as const;
const skipped = { file: passing.file, project: "skip", durationMs: 70, status: "skipped" } as const;
const red = { file: "red.test.ts", project: "run", durationMs: 100, status: "failed", failed: true } as const;

async function captureModules(rows: readonly (Omit<BaselineFileDuration, "status"> & { status: string })[]) {
  const repo = makeRepo({ "vitest.mjs": `
    import { writeFileSync } from 'node:fs';
    import { resolve } from 'node:path';
    const rows = ${JSON.stringify(rows)};
    const args = process.argv.slice(2);
    const retry = args.includes('--poolOptions.forks.singleFork');
    if (args[0] === 'list') {
      console.log(JSON.stringify([...new Set(rows.map(r => r.file))].map(file => ({ file: resolve(file) }))));
    } else {
      const selected = retry ? rows.filter(r => args.includes(resolve(r.file))) : rows;
      const modules = selected.map(row => {
        const status = retry ? 'passed' : row.status;
        return {
          moduleId: resolve(row.file), project: { name: row.project },
          state: () => status === 'failed' ? 'failed' : 'passed',
          diagnostic: () => ({ duration: retry ? 1 : row.durationMs }),
          children: { allTests: () => [{ fullName: 'fixture', result: () => ({ state: status }) }] },
          errors: () => [],
        };
      });
      const path = args.find(a => a.startsWith('--reporter=') && a.endsWith('.mjs')).slice(11);
      const reporter = new (await import(path)).default();
      reporter.onTestRunStart(modules);
      for (const module of modules) {
        reporter.onTestModuleStart(module);
        reporter.onTestModuleEnd(module);
      }
      // Simulate an unrecognized timing status at the report boundary.
      if (!retry) for (const row of selected) {
        if (row.status === 'unknown') reporter.report.fileDurations[JSON.stringify([row.file, row.project])].status = row.status;
      }
      const failed = modules.some(m => m.state() === 'failed');
      reporter.onTestRunEnd(modules, [], failed ? 'failed' : 'passed');
      if (!retry) writeFileSync('first.json', JSON.stringify(reporter.report));
      process.exitCode = Number(failed);
    }` });
  const baseline = await captureBaseline(repo, { test: "node vitest.mjs run" });
  return { entry: baseline.commands.test!, report: readTestReport(join(repo, "first.json"))! };
}

test("the reporter writes each module's status beside its duration under its file and project key while the longest-file summary keeps its old shape", async () => {
  const { entry, report } = await captureModules([passing, skipped, red]);
  expect(report.fileDurations).toEqual(Object.fromEntries(
    [passing, skipped, red].map(timing => [JSON.stringify([timing.file, timing.project]), timing]),
  ));
  expect(report.completed[passing.file]?.status).toBe("skipped");
  expect(report.duplicateCompletions).toEqual([passing.file]);
  expect(entry.longestFile).toEqual({ file: red.file, project: red.project, durationMs: red.durationMs, failed: true });
  expect(entry.fileDurationSumMs).toBe(175);
});

test("one path with opposite statuses in two projects keeps each project's status in the capture", async () => {
  const { entry } = await captureModules([skipped, passing, red]);
  expect(entry).toMatchObject({ exitCode: 0, recovery: { rerunFiles: 1, droppedFiles: 1, firstPassStrandedFiles: 0 } });
  expect(entry.fileDurations).toEqual([skipped, passing, red]);
});

const capacity = { forkCap: 2, cores: 4 };
const five = Array.from({ length: 5 }, (_, i) => ({
  file: `valid-${i}.test.ts`, project: "run", durationMs: 10, status: "passed" as const,
}));
const outlier = { ...skipped, file: "outlier.test.ts", durationMs: 10 };

function cost(records: BaselineFileDuration[], extra: Partial<BaselineCommand> = {}) {
  return classifyTestCost({
    manifest: records.map(r => r.file),
    candidate: records.map((r, i) => ({
      file: r.file, project: r.project!, durationMs: r.durationMs * (r.file === outlier.file ? 100 : i + 1), status: "passed",
    })),
    entry: { exitCode: 0, fingerprints: [], capacity, fileDurations: records, ...extra },
    candidateCapacity: capacity,
    inBaselineTree: () => true,
  });
}

test("five valid positive pairs plus one timed skipped baseline outlier give a median that differs from the six-pair median", () => {
  const measured = cost([...five, outlier]);
  expect(measured).toMatchObject({ scale: 3, scaleFiles: 5, grownRule: "measured" });
  expect(measured.files).toEqual([{
    file: outlier.file, project: outlier.project, basis: "pre-existing",
    verdict: "unmeasured", reason: "skipped baseline", candidateMs: 1000,
  }]);
  expect(cost([...five, { ...outlier, status: undefined }])).toMatchObject({ scale: 3.5, scaleFiles: 6 });
  expect(cost([...five, outlier], { partial: true }).files.map(f => f.reason))
    .toEqual([...five.map(() => "partial capture"), "skipped baseline"]);
});

test("a persisted cost row naming the skipped baseline reason round-trips through the cost row reader", () => {
  const dir = makeTestTempDir("module-status-");
  const { sources, ...measured } = cost([...five, outlier]);
  const row: TestCostRow = {
    ...measured, subject: "commit", nonce: "nonce", manifestReport: "report.json",
    baseline: { commit: null, timingOrigin: null, tree: "no commit" },
    capacity: { baseline: capacity, candidate: capacity },
    sources: { candidate: "test-reporter", baseline: sources }, source: null,
  };
  expect(row.files[0]?.reason).toBe("skipped baseline");
  persistTestCost(dir, "T5", row);
  expect(readPersistedTestCost(dir, "T5")).toEqual(row);
});

test("a failed baseline record and one with an unreadable status keep their old outcomes while a skipped one in the same median is left out", async () => {
  const unreadable = { ...five[4]!, status: "unknown" };
  const { entry } = await captureModules([...five.slice(0, 4), unreadable, outlier, red]);
  const persisted = JSON.parse(JSON.stringify(entry)) as BaselineCommand;
  const records = persisted.fileDurations!;
  expect(records.find(r => r.file === unreadable.file)).not.toHaveProperty("status");
  expect(records.find(r => r.file === red.file)).toEqual(red);
  for (const baselineRecords of [
    records,
    records.map(r => r.file === unreadable.file ? { ...r, status: unreadable.status } as BaselineFileDuration : r),
  ]) {
    const measured = cost(baselineRecords);
    expect(measured).toMatchObject({ scale: 3, scaleFiles: 5, grownRule: "measured" });
    expect(measured.files.map(({ file, reason }) => [file, reason]))
      .toEqual([[outlier.file, "skipped baseline"], [red.file, "no baseline record"]]);
  }
  expect(cost(records.map(r => r.file === red.file ? { ...r, status: "skipped" } : r))
    .files.find(f => f.file === red.file)?.reason).toBe("no baseline record");
});
