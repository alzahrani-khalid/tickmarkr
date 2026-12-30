import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { captureBaseline } from "../../src/gates/baseline.js";
import * as git from "../../src/run/git.js";
import { makeRepo } from "../helpers/tmprepo.js";

const command = "node vitest.mjs run --globals --configLoader native";
const runner = join(import.meta.dirname, "../../node_modules/vitest/vitest.mjs");
const file = "fixture.test.mjs";
const serialFlag = "--poolOptions.forks.singleFork";
const stable = `test('stable', () => { throw new Error('constant failure'); });`;

afterEach(() => vi.restoreAllMocks());

type Mode = "single" | "duplicate-first" | "duplicate-retry" | "missing" | "load" | "suite" | "runner" | "exhaustion";

function fixture(body: string, mode: Mode = "single", project = "unit") {
  return realpathSync(makeRepo({
    [file]: body,
    "vitest.config.mjs": `
      const phase = process.env.BASELINE_TEST_PHASE;
      const project = name => ({ test: { name, include: [${JSON.stringify(file)}, 'load.test.mjs'] } });
      const extra = ${JSON.stringify(mode)} === 'duplicate-' + phase ? [project('second')] : [];
      export default { test: { projects: [project(${JSON.stringify(project)}), ...extra] } };
    `,
    ...(mode === "load" ? { "load.test.mjs": `
      if (process.env.BASELINE_TEST_PHASE === 'first') throw new Error('collection failed');
      test('collected after retry', () => {});
    ` } : {}),
    "vitest.mjs": `
      import { spawnSync } from 'node:child_process';
      const args = process.argv.slice(2);
      const mode = ${JSON.stringify(mode)};
      const phase = args[0] === 'list' ? 'list' : args.includes(${JSON.stringify(serialFlag)}) ? 'retry' : 'first';
      const forwarded = mode === 'missing' ? args.filter(arg => !arg.startsWith('--reporter=') || arg === '--reporter=default') : args;
      const result = spawnSync(process.execPath, [${JSON.stringify(runner)}, ...forwarded],
        { stdio: 'inherit', env: { ...process.env, BASELINE_TEST_PHASE: phase } });
      if (result.error) throw result.error;
      if (mode === 'exhaustion' && phase === 'first') console.error('Error: spawn EAGAIN');
      process.exitCode = result.status ?? 1;
    `,
  }));
}

async function capture(repo: string) {
  return (await captureBaseline(repo, { test: command })).commands.test!;
}

test("a red Vitest capture records each failing test by project, file, full title and message", async () => {
  const entry = await capture(fixture(`
    describe('outer', () => {
      describe('inner', () => {
        test('soft failures', () => {
          expect.soft(false, 'first message').toBe(true);
          expect.soft(false, 'second message').toBe(true);
        });
      });
      test.each([1, 2])('repeated', () => { throw new Error('constant message'); });
      test('green', () => {});
    });
  `));
  expect(entry.exitCode).toBe(1);
  expect(entry.fingerprints).toEqual(expect.arrayContaining([expect.stringContaining("soft failures")]));
  const repeated = { project: "unit", file, title: "outer > repeated", messages: ["constant message"] };
  expect(entry.recordedTests).toEqual([
    { project: "unit", file, title: "outer > inner > soft failures",
      messages: ["first message: expected false to be true // Object.is equality", "second message: expected false to be true // Object.is equality"] },
    repeated,
    repeated,
  ]);
}, 60_000);

test("the project of a file is part of the entry and one file run by two projects records no list", async () => {
  for (const project of ["unit", "integration"]) {
    const entry = await capture(fixture(stable, "single", project));
    expect(entry.recordedTests).toEqual([{ project, file, title: "stable", messages: ["constant failure"] }]);
  }
  for (const mode of ["duplicate-first", "duplicate-retry"] as const) {
    const entry = await capture(fixture(stable, mode));
    expect(entry.recovery?.rerunFiles, mode).toBe(1);
    expect(entry, mode).not.toHaveProperty("recordedTests");
  }

  const shell = git.sh;
  vi.spyOn(git, "sh").mockImplementation(async (cmd, cwd, timeout, options) => {
    const result = await shell(cmd, cwd, timeout, options);
    if (!cmd.includes(serialFlag) || !result.capacity) return result;
    return { ...result, capacity: { ...result.capacity, cores: result.capacity.cores + 1 } };
  });
  const differentCapacity = await capture(fixture(stable));
  expect(differentCapacity.exitCode).toBe(1);
  expect(differentCapacity.fingerprints.length).toBeGreaterThan(0);
  expect(differentCapacity).not.toHaveProperty("recordedTests");
}, 60_000);

test("two captures whose messages differ only in a temporary path or a duration or a number record the same entry and a changed word after the path does not", async () => {
  const run = async (path: string, duration: string, count: string, word = "blocked") => {
    const entry = await capture(fixture(`
      test('diagnostic', () => {
        throw new Error('read ' + process.cwd() + '/src/file.ts, temp ' + ${JSON.stringify(path)}
          + ' ${word} in (${duration}), count ${count}. TS2304 stays');
      });
    `));
    return entry.recordedTests;
  };
  const first = await run("/tmp/alpha-38/path/log.txt", "9ms", "+2.7");
  const second = await run("/private/var/folders/9h/other/T/beta-23/long/partial…", "1m2.5s", "-3e2");
  const third = await run("/var/tmp/another/path...", "300µs", "8", "missing");
  expect(first).toEqual([{ project: "unit", file, title: "diagnostic",
    messages: ["read <root>/src/file.ts, temp <tmp> blocked in (<dur>), count #. TS2304 stays"] }]);
  expect(second).toEqual(first);
  expect(third?.[0]?.messages).toEqual(["read <root>/src/file.ts, temp <tmp> missing in (<dur>), count #. TS2304 stays"]);
}, 60_000);

test("a partial recovery keeps the still red test and records no entry for the one that passed", async () => {
  const transient = `
    test('transient', () => {
      if (process.env.BASELINE_TEST_PHASE === 'first') throw new Error('gone on recovery');
    });
  `;
  const entry = await capture(fixture(stable + transient));
  expect(entry.recovery).toMatchObject({ rerunFiles: 1, droppedFiles: 0 });
  expect(entry.recordedTests).toEqual([{ project: "unit", file, title: "stable", messages: ["constant failure"] }]);
  const recovered = await capture(fixture(transient));
  expect(recovered).toMatchObject({ exitCode: 0, fingerprints: [], recordedTests: [],
    recovery: { rerunFiles: 1, droppedFiles: 1 } });
  const green = await capture(fixture("test('green from the start', () => {});"));
  expect(green).toMatchObject({ exitCode: 0, recordedTests: [] });
}, 60_000);

test("a capture that was killed or has no bound report or carries a load or runner error records no list", async () => {
  for (const mode of ["missing", "runner", "exhaustion"] as const) {
    const extra = mode === "runner" ? `
      test('unhandled exception', async () => {
        if (process.env.BASELINE_TEST_PHASE === 'first') {
          setTimeout(() => { throw new Error('unhandled runner error'); }, 0);
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      });
    ` : "";
    const entry = await capture(fixture(stable + extra, mode));
    expect(entry, mode).not.toHaveProperty("recordedTests");
    if (mode === "missing") expect(entry.invalidCause).toBe("infra");
    if (mode === "exhaustion") expect(entry.invalidCause).toBe("resource-exhaustion");
    if (mode === "runner") expect(entry.exitCode, mode).toBe(1);
  }
  const shell = git.sh;
  vi.spyOn(git, "sh").mockImplementation((cmd, cwd, timeout, options) =>
    shell(cmd, cwd, cmd.includes(serialFlag) ? 200 : timeout, options));
  const killed = await capture(fixture(stable + `
    test('hangs only on recovery', async () => {
      if (process.env.BASELINE_TEST_PHASE === 'retry') await new Promise(() => {});
    });
  `));
  expect(killed.invalidCause).toBe("ceiling-kill");
  expect(killed).not.toHaveProperty("recordedTests");
}, 60_000);

test("a scripted command keeps its baseline entry byte for byte", async () => {
  const repo = makeRepo({ "run.sh": "printf '%s\\n' 'FAIL old.test.ts > existing failure' >&2\nexit 1\n" });
  const script = "sh run.sh";
  const capacity = { forkCap: 2, cores: 4 };
  const shell = git.sh;
  vi.spyOn(git, "sh").mockImplementation(async (...args) => ({
    ...await shell(...args), activeDurationMs: 23, capacity,
  }));
  const baseline = await captureBaseline(repo, { test: script });
  expect(JSON.stringify(baseline.commands.test)).toBe(JSON.stringify({
    exitCode: 1,
    parts: {}, // v2.53.0: how each part of a command that is made of several ended; none here
    fingerprints: ["FAIL old.test.ts > existing failure"],
    fingerprintVersion: 2,
    listedFailures: [], // v2.50.0: which tests a runner such as Jest listed as failed; none here
    listedBy: 2, // v2.59.0: by which readers
    // v2.59.0: what it said of failures in lines that nothing here reads; none here
    unread: { lines: [], counts: {}, tests: true },
    missingCommand: false,
    durationMs: 23,
    fileDurationSumMs: null,
    impliedParallelism: null,
    longestFile: null,
    fileDurations: null,
    fileCount: null,
    ceilingMs: git.DEFAULT_SHELL_TIMEOUT_MS,
    capacity,
    commandIdentity: createHash("sha256").update(script).digest("hex"),
  }));
});

test("a file that does not load or a hook that fails is recorded beside the failed tests, and one that recovered is not", async () => {
  const suite = (when: string) => `
    describe('suite with a broken hook', () => {
      afterAll(() => { if (${when}) throw new Error('outside the test body'); });
      test('runs', () => {});
    });
  `;
  const body = { project: "unit", file, title: "stable", messages: ["constant failure"] };
  expect((await capture(fixture(stable, "load"))).recordedTests).toEqual([body]);
  expect((await capture(fixture(stable + suite("process.env.BASELINE_TEST_PHASE === 'first'"), "suite"))).recordedTests).toEqual([body]);
  expect((await capture(fixture(stable + suite("true"), "suite"))).recordedTests).toEqual([body,
    { project: "unit", file, title: "suite with a broken hook", messages: ["outside the test body"], outside: true }]);
}, 60_000);
