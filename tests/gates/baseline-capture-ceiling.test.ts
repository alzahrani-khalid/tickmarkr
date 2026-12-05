import { afterEach, expect, test, vi } from "vitest";
import { CAPTURE_CEILING_MS, CAPTURE_HARD_MAX_MS, captureBaseline, captureCeilingMs, freshFailures } from "../../src/gates/baseline.js";
import { diagnosticAdmission } from "../../src/gates/run-gates.js";
import * as git from "../../src/run/git.js";
import { makeRepo } from "../helpers/tmprepo.js";

afterEach(() => vi.restoreAllMocks());

const minute = 60_000;

test("test: a baseline capture runs each command under the ceiling its own prior scales to by every row of the closed ceiling table, never below thirty minutes or above four hours, its kill line naming that ceiling, so a fixed or unbounded ceiling fails", async () => {
  expect(CAPTURE_CEILING_MS).toBe(30 * minute);
  expect(CAPTURE_HARD_MAX_MS).toBe(240 * minute);
  const repo = makeRepo({ "base.txt": "base\n" });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const armed: number[] = [];
  vi.spyOn(git, "sh").mockImplementation(async (_cmd, _cwd, timeout) => {
    armed.push(timeout!);
    return { code: 137, stdout: "partial output", stderr: "", timedOut: true, durationMs: timeout };
  });
  const rows: Array<[unknown, number]> = [
    [undefined, 30 * minute],
    [{ durationMs: 30 * minute, ceilingMs: 90 * minute }, 90 * minute],
    [{ exitCode: 0, durationMs: 28 * minute, ceilingMs: 84 * minute }, 84 * minute],
    [{ durationMs: 2_000_000 }, 6_000_000],
    [{ durationMs: 5 * minute }, 30 * minute],
    [{ durationMs: 10 * 60 * minute }, 240 * minute],
    [{ ceilingMs: "9000000" }, 30 * minute],
    [{ ceilingMs: NaN }, 30 * minute],
    [{ ceilingMs: Infinity }, 30 * minute],
    [{ ceilingMs: -1 }, 30 * minute],
    [{ durationMs: "2000000" }, 30 * minute],
    [null, 30 * minute],
    ["prior", 30 * minute],
    [42, 30 * minute],
    [{ durationMs: Number.MAX_VALUE }, 240 * minute],
    [{ ceilingMs: 10 * 60 * minute }, 240 * minute],
    [{ durationMs: 0 }, 30 * minute],
  ];
  for (const [prior, expected] of rows) {
    armed.length = 0; errors.mockClear();
    const captured = await captureBaseline(repo, { build: "probe build", test: "probe test" }, { priors: { build: prior } });
    const floorRerun = CAPTURE_CEILING_MS * 3;
    const buildReruns = expected === CAPTURE_CEILING_MS;
    const settledBuild = buildReruns ? floorRerun : expected;
    expect(armed).toEqual([expected, ...(buildReruns ? [floorRerun] : []), CAPTURE_CEILING_MS, floorRerun]);
    expect(errors).toHaveBeenCalledTimes(armed.length);
    expect(errors.mock.calls[0]?.[0]).toContain(`"build" was killed at its ${expected}ms ceiling`);
    expect(errors.mock.calls.at(-2)?.[0]).toContain(`"test" was killed at its ${CAPTURE_CEILING_MS}ms ceiling`);
    expect(errors.mock.calls.at(-1)?.[0]).toContain(`"test" was killed at its ${floorRerun}ms ceiling`);
    expect(captured.commands.build).toMatchObject({ infra: true, invalidCause: "ceiling-kill", durationMs: settledBuild, ceilingMs: settledBuild * 3, fingerprints: [] });
    expect(captured.commands.build?.exitCode).toBeUndefined();
  }
});

test("test: a persisted prior that is null, not an object or not a finite number counts as no measurement without a throw, so a prior dereferenced or coerced before validation fails", async () => {
  const repo = makeRepo({ "base.txt": "base\n" });
  const armed: number[] = [];
  vi.spyOn(git, "sh").mockImplementation(async (_cmd, _cwd, timeout) => {
    armed.push(timeout!);
    return { code: 0, stdout: "", stderr: "", durationMs: 1 };
  });
  const persisted = ['null', 'false', '17', '"2000000"', '[]', '{}', '{"durationMs":null}',
    '{"durationMs":"2000000"}', '{"durationMs":-1}', '{"ceilingMs":"9000000","durationMs":2000000}'];
  const invalid = [...persisted.map(bytes => JSON.parse(bytes)), { durationMs: NaN }, { durationMs: Infinity },
    { ceilingMs: NaN, durationMs: 2_000_000 }, { ceilingMs: Infinity, durationMs: 2_000_000 },
    { ceilingMs: -1, durationMs: 2_000_000 },
    { durationMs: { valueOf: () => { throw new Error("must never coerce a prior"); } } }];
  for (const prior of invalid) {
    expect(captureCeilingMs(prior)).toBe(30 * minute);
    await expect(captureBaseline(repo, { test: "probe test" }, { priors: { test: prior } })).resolves.toMatchObject({ commands: { test: { exitCode: 0 } } });
  }
  expect(armed).toEqual(invalid.map(() => 30 * minute));
  // Only the field the gate helper reads is validated: a real ceiling takes precedence.
  expect(captureCeilingMs({ ceilingMs: 90 * minute, durationMs: "invalid but unused" })).toBe(90 * minute);
});

test("a baseline capture killed at its ceiling keeps the parent runner's completed file durations with its capacity, marked partial, never a nested runner's", async () => {
  const repo = makeRepo({ "vitest.mjs": `
    import { execFileSync } from 'node:child_process';
    import { resolve } from 'node:path';
    const modules = [['a.test.ts', 'one', 15], ['a.test.ts', 'two', 20], ['red.test.ts', 'two', 7], ['pending.test.ts', 'one', 600]]
      .map(([file, project, duration]) => ({ moduleId: resolve(file), project: { name: project },
        diagnostic: () => ({ duration }), state: () => file === 'red.test.ts' ? 'failed' : 'passed',
        children: { allTests: () => [] } }));
    if (process.argv.includes('list')) console.log(JSON.stringify(modules.map(m => ({ file: m.moduleId }))));
    else {
      const path = process.argv.find(a => a.startsWith('--reporter=') && a.endsWith('.mjs')).slice(11);
      const reporter = new (await import(path)).default();
      reporter.onTestRunStart(modules);
      for (const module of modules) {
        reporter.onTestModuleStart(module);
        if (module !== modules.at(-1)) reporter.onTestModuleEnd(module);
      }
      execFileSync(process.execPath, ['-e', 'console.log(" ✓ |two| nested.test.ts (1 test) 999999ms")'], { stdio: 'inherit' });
      console.log('FAIL red.test.ts > cannot forgive a partial capture');
      setInterval(() => {}, 1000);
    }` });
  const shell = git.sh;
  const aboveFloor = CAPTURE_CEILING_MS + 1;
  vi.spyOn(git, "sh").mockImplementation(async (cmd, cwd, armed, options) => {
    expect(armed).toBe(aboveFloor);
    const result = await shell(cmd, cwd, 3000, options); // real group kill at a fixture-sized ceiling
    expect(result.stdout).toContain("nested.test.ts (1 test) 999999ms");
    return result;
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const baseline = await captureBaseline(repo, { test: "node vitest.mjs run" }, { priors: { test: { ceilingMs: aboveFloor } } });
  const entry = baseline.commands.test!;
  expect(entry).toMatchObject({ infra: true, invalidCause: "ceiling-kill", partial: true, capacity: git.resolvedCapacity(),
    fingerprints: [], fileDurationSumMs: 42, fileOutcomes: true });
  expect(entry.exitCode).toBeUndefined();
  const failure = "FAIL red.test.ts > cannot forgive a partial capture";
  expect(freshFailures(entry, failure)).toMatchObject({ baselineRed: false, forgiven: [], failing: [failure] });
  expect(entry.fileDurations).toEqual([
    { file: "a.test.ts", project: "one", durationMs: 15, status: "skipped" },
    { file: "a.test.ts", project: "two", durationMs: 20, status: "skipped" },
    { file: "red.test.ts", project: "two", durationMs: 7, failed: true, status: "failed" },
  ]);
  expect(diagnosticAdmission(baseline, ["a.test.ts"])).toMatchObject({
    admitted: true, estimatedMs: 35, denominatorBasis: "elapsed-at-kill", costRatio: 35 / entry.durationMs!,
  });
});
