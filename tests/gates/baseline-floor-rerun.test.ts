import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { CAPTURE_CEILING_MS, CAPTURE_HARD_MAX_MS, captureBaseline } from "../../src/gates/baseline.js";
import * as git from "../../src/run/git.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

afterEach(() => vi.restoreAllMocks());

const floor = CAPTURE_CEILING_MS;
const firstDuration = floor + 38; // R241
const impliedCeiling = 3 * firstDuration;
const killed = (durationMs: number) => ({ code: 137, stdout: "", stderr: "", timedOut: true, durationMs });
const green = { code: 0, stdout: "", stderr: "", durationMs: 123 };

test("a first capture killed at the floor ceiling with no prior reruns once at the ceiling its kill implies and the second marked invocation owns the receipt the timings and the entry", async () => {
  const repo = makeRepo({ "vitest.mjs": `
    import { resolve } from 'node:path';
    const args = process.argv.slice(2);
    if (args.includes('list')) {
      console.log(JSON.stringify([{ file: resolve('second.test.ts') }]));
    } else {
      const mark = process.env.CAPTURE_MARK;
      const path = args.find(arg => arg.startsWith('--reporter=') && arg.endsWith('.mjs')).slice(11);
      const reporter = new (await import(path)).default();
      const module = { moduleId: resolve(mark + '.test.ts'), diagnostic: () => ({ duration: mark === 'first' ? 42 : 17 }),
        state: () => 'passed', children: { allTests: () => [] } };
      reporter.onTestRunStart([module]);
      reporter.onTestModuleStart(module);
      reporter.onTestModuleEnd(module);
      console.log('capture marker: ' + mark);
    }
  ` });
  const artifactDir = makeTestTempDir("baseline-floor-evidence-");
  const shell = git.sh;
  const capture = vi.spyOn(git, "sh").mockImplementation(async (cmd, cwd, _armed, options) => {
    const first = capture.mock.calls.length === 1;
    const result = await shell(cmd, cwd, 5_000, { ...options, env: { ...options?.env, CAPTURE_MARK: first ? "first" : "second" } });
    return first ? { ...result, code: 137, timedOut: true, durationMs: firstDuration } : { ...result, durationMs: 123 };
  });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});

  const baseline = await captureBaseline(repo, { test: "node vitest.mjs run" }, { evidence: { artifactDir } });

  expect(capture.mock.calls.map(call => call[2])).toEqual([floor, impliedCeiling]);
  expect(capture.mock.calls[0]![0]).not.toBe(capture.mock.calls[1]![0]);
  expect(baseline.commands.test).toMatchObject({
    exitCode: 0, fingerprints: [], durationMs: 123, ceilingMs: 600_000,
    fileDurationSumMs: 17, fileCount: 1, fileCountSource: "manifest",
  });
  expect(baseline.commands.test?.fileDurations).toEqual([expect.objectContaining({ file: "second.test.ts", durationMs: 17 })]);
  expect(baseline.commands.test?.partial).toBeUndefined();
  const receipt = baseline.evidenceReceipts!.test!;
  expect(receipt.nonce).toBe(receipt.invocationId);
  expect(receipt.termination).toMatchObject({ kind: "exit", exitCode: 0, timedOut: false });
  expect(readFileSync(join(artifactDir, receipt.stdout.path), "utf8")).toBe("capture marker: second\n");
  expect(errors.mock.calls.map(([message]) => message)).toEqual([
    expect.stringContaining(`killed at its ${floor}ms ceiling`),
    expect.stringContaining(`completed at its ${impliedCeiling}ms ceiling`),
  ]);
});

test("a capture killed at the floor despite a valid prior too small to lift it reruns exactly once", async () => {
  const repo = makeRepo({ "base.txt": "base\n" });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const capture = vi.spyOn(git, "sh").mockResolvedValueOnce(killed(firstDuration)).mockResolvedValue(green);

  const baseline = await captureBaseline(repo, { test: "probe test" }, { priors: { test: { durationMs: 300_000 } } });

  expect(capture.mock.calls.map(call => call[2])).toEqual([floor, impliedCeiling]);
  expect(baseline.commands.test).toMatchObject({ exitCode: 0, durationMs: 123 });
});

test("a capture whose ceiling a prior raised above the floor settles after a ceiling kill without a rerun", async () => {
  const repo = makeRepo({ "base.txt": "base\n" });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const capture = vi.spyOn(git, "sh").mockResolvedValue(killed(impliedCeiling + 10));

  const baseline = await captureBaseline(repo, { test: "probe test" }, { priors: { test: { durationMs: firstDuration } } });

  expect(capture.mock.calls.map(call => call[2])).toEqual([impliedCeiling]);
  expect(baseline.commands.test).toMatchObject({
    invalidCause: "ceiling-kill", durationMs: impliedCeiling + 10, ceilingMs: 3 * (impliedCeiling + 10),
  });
  expect(errors.mock.calls.map(([message]) => message)).toEqual([expect.stringContaining("nothing is forgiven")]);
});

test("a rerun killed again keeps its own entry with the implied ceiling of its duration and never runs a third time", async () => {
  const repo = makeRepo({ "base.txt": "base\n" });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const durationMs = impliedCeiling + 19;
  const capture = vi.spyOn(git, "sh").mockResolvedValueOnce(killed(firstDuration)).mockResolvedValue(killed(durationMs));

  const baseline = await captureBaseline(repo, { test: "probe test" });

  expect(capture.mock.calls.map(call => call[2])).toEqual([floor, impliedCeiling]);
  expect(baseline.commands.test).toMatchObject({
    infra: true, partial: true, invalidCause: "ceiling-kill", fingerprints: [], durationMs, ceilingMs: 3 * durationMs,
  });
  expect(baseline.commands.test?.exitCode).toBeUndefined();
});

test("a rerun never arms a ceiling above the hard maximum and only a settled kill prints the forgives nothing line", async () => {
  const repo = makeRepo({ "base.txt": "base\n" });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const capture = vi.spyOn(git, "sh").mockResolvedValue(killed(CAPTURE_HARD_MAX_MS));

  await captureBaseline(repo, { test: "probe test" });

  expect(capture.mock.calls.map(call => call[2])).toEqual([floor, CAPTURE_HARD_MAX_MS]);
  const lines = errors.mock.calls.map(([message]) => message as string);
  expect(lines).toEqual([
    expect.stringContaining(`killed at its ${floor}ms ceiling — rerunning once at ${CAPTURE_HARD_MAX_MS}ms`),
    expect.stringContaining(`killed at its ${CAPTURE_HARD_MAX_MS}ms ceiling`),
  ]);
  expect(lines.filter(line => line.includes("nothing is forgiven"))).toEqual([lines[1]]);
});
