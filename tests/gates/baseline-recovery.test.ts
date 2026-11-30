import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { CAPTURE_CEILING_MS, captureBaseline, freshFailures } from "../../src/gates/baseline.js";
import * as git from "../../src/run/git.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

const command = "node vitest.mjs run --globals --configLoader native";
const stable = "tests/stable.test.mjs";
const transient = "tests/transient.test.mjs";
const stranded = "tests/stranded.test.mjs";
const green = "tests/green.test.mjs";
const serialFlag = "--poolOptions.forks.singleFork";

afterEach(() => vi.restoreAllMocks());

function realRunner(keepRed: boolean) {
  const testBody = (file: string, body: string, timeout = 5_000) => `
    import { appendFileSync } from 'node:fs';
    import { isMainThread } from 'node:worker_threads';
    const phase = process.env.T21_PHASE;
    function mark(event) {
      appendFileSync('bodies.jsonl', JSON.stringify({ file: ${JSON.stringify(file)}, phase, event, pid: process.pid, isMainThread }) + '\\n');
    }
    test(${JSON.stringify(file === stable ? "deterministic failure" : "fixture body")}, async () => {
      mark('start');
      try { ${body} } finally { mark('end'); }
    }, ${timeout});
  `;
  return realpathSync(makeRepo({
    "vitest.config.mjs": "export default { test: { pool: 'threads' } };",
    "vitest.mjs": `
      import { appendFileSync } from 'node:fs';
      import { spawnSync } from 'node:child_process';
      const args = process.argv.slice(2);
      const phase = args[0] === 'list' ? 'list' : args.includes(${JSON.stringify(serialFlag)}) ? 'rerun' : 'first';
      appendFileSync('invocations.jsonl', JSON.stringify({ phase, args }) + '\\n');
      // Emulate the first worker pool leaving one file unreported. Collection still lists it,
      // and the real runner executes it on recovery only if the capture selects it.
      if (phase === 'first') args.push('--exclude=${stranded}');
      const run = spawnSync(process.execPath, [${JSON.stringify(join(import.meta.dirname, "../../node_modules/vitest/vitest.mjs"))}, ...args],
        { stdio: 'inherit', env: { ...process.env, T21_PHASE: phase } });
      if (run.error) throw run.error;
      process.exitCode = run.status ?? 1;
    `,
    ...(keepRed ? { [stable]: testBody(stable, "expect('stable result').toBe('stable expectation');") } : {}),
    [transient]: keepRed
      ? testBody(transient, "if (phase === 'first') expect('busy host').toBe('retry passes');")
      : testBody(transient, "if (phase === 'first') await new Promise(() => {});", 100),
    [stranded]: testBody(stranded, "expect(1).toBe(1);"),
    [green]: testBody(green, "expect(2).toBe(2);"),
  }));
}

function jsonLines<T>(repo: string, path: string): T[] {
  return readFileSync(join(repo, path), "utf8").trim().split("\n").map(line => JSON.parse(line));
}

function invocations(repo: string) {
  return jsonLines<{ phase: string; args: string[] }>(repo, "invocations.jsonl");
}

function bodies(repo: string) {
  return jsonLines<{ file: string; phase: string; event: string; pid: number; isMainThread: boolean }>(repo, "bodies.jsonl");
}

test("a red baseline capture reruns its failed and unreported files once in one serial invocation and records only the deterministic failure that survives", async () => {
  const repo = realRunner(true);
  const artifactDir = makeTestTempDir("baseline-recovery-evidence-");
  const shell = git.sh;
  const timed = vi.spyOn(git, "sh");
  timed.mockImplementation((cmd, cwd, timeout, opts) => shell(cmd, cwd, timeout, opts));
  const baseline = await captureBaseline(repo, { test: command }, { evidence: { artifactDir } });
  const entry = baseline.commands.test!;
  expect(entry).toMatchObject({ exitCode: 1, fingerprintVersion: 2, fileCount: 4, fileCountSource: "manifest",
    recovery: { rerunFiles: 3, droppedFiles: 1, firstPassStrandedFiles: 1 } });
  expect(entry.infra).toBeUndefined();
  expect(entry.fingerprints.join("\n")).toContain("deterministic failure");
  expect(entry.fingerprints.join("\n")).not.toMatch(/busy host|retry passes|fixture body/);
  expect(entry.fileDurations).toEqual(expect.arrayContaining([
    expect.objectContaining({ file: green }),
    expect.objectContaining({ file: stable, failed: true }),
    expect.objectContaining({ file: transient, failed: true }),
  ]));
  expect(entry.fileDurations).toHaveLength(3);

  const runs = invocations(repo);
  expect(runs.map(run => run.phase)).toEqual(["first", "list", "rerun"]);
  const args = runs[2]!.args;
  expect(args).toEqual(expect.arrayContaining([serialFlag, "--pool=forks", "--no-file-parallelism", ...[stable, transient, stranded].map(file => join(repo, file))]));
  expect(timed.mock.calls.map(call => call[2])).toEqual([CAPTURE_CEILING_MS, expect.any(Number)]);
  expect(timed.mock.calls[1]![2]).toBeLessThanOrEqual(CAPTURE_CEILING_MS - entry.durationMs!);
  const events = bodies(repo).filter(event => event.phase === "rerun");
  expect(events.filter(event => event.event === "start").map(event => event.file).sort()).toEqual([stable, stranded, transient]);
  expect(events.map(event => event.event)).toEqual(["start", "end", "start", "end", "start", "end"]);
  expect(events.every(event => event.isMainThread)).toBe(true);
  expect(new Set(events.map(event => event.pid)).size).toBe(1);

  const first = baseline.evidenceReceipts!.test!;
  const retry = baseline.recoveryEvidenceReceipts!.test!;
  expect(first.nonce).toBe(first.invocationId);
  expect(retry.nonce).toBe(retry.invocationId);
  expect(retry.nonce).not.toBe(first.nonce);
  expect(readFileSync(join(artifactDir, first.stderr.path), "utf8")).toContain("busy host");
  expect(readFileSync(join(artifactDir, retry.stderr.path), "utf8")).toContain("deterministic failure");
}, 60_000);

test("a planted timeout and a planted stranded file that pass alone are not recorded as forgiveness and each target is shown to have run", async () => {
  const repo = realRunner(false);
  const artifactDir = makeTestTempDir("baseline-timeout-evidence-");
  const baseline = await captureBaseline(repo, { test: command }, { evidence: { artifactDir } });
  const first = baseline.evidenceReceipts!.test!;
  expect(readFileSync(join(artifactDir, first.stderr.path), "utf8")).toContain("Test timed out");
  expect(bodies(repo).filter(event => event.file === stranded).map(event => [event.phase, event.event])).toEqual([
    ["rerun", "start"], ["rerun", "end"],
  ]);
  expect(bodies(repo).filter(event => event.file === transient).map(event => [event.phase, event.event])).toEqual([
    ["first", "start"], ["rerun", "start"], ["rerun", "end"],
  ]);
  expect(baseline.commands.test).toMatchObject({ exitCode: 0, fingerprints: [],
    recovery: { rerunFiles: 2, droppedFiles: 1, firstPassStrandedFiles: 1 } });
}, 60_000);

const printedFailure = `FAIL ${stable} > deterministic failure`;
function protocolPeer(mode: string) {
  return makeRepo({
    "vitest.mjs": `
      import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
      import { resolve } from 'node:path';
      const args = process.argv.slice(2);
      const phase = args[0] === 'list' ? 'list' : args.includes(${JSON.stringify(serialFlag)}) ? 'rerun' : 'first';
      appendFileSync('invocations.jsonl', JSON.stringify({ phase, args }) + '\\n');
      const mode = ${JSON.stringify(mode)};
      const [stable, stranded, green] = ${JSON.stringify([stable, stranded, green])};
      const files = [stable, stranded, green];
      if (phase === 'list') console.log(JSON.stringify(files.map(file => ({ file: resolve(file) }))));
      else {
        const path = args.find(arg => arg.startsWith('--reporter=') && arg.endsWith('.mjs')).slice(11);
        const reporter = new (await import(path)).default();
        const retry = phase === 'rerun';
        const requested = retry ? mode === 'none' ? [] : [stable, stranded] : files;
        if (retry && mode === 'extra') requested.push(green);
        const moduleFor = file => ({
          moduleId: resolve(file), state: () => file === stable ? 'failed' : 'passed', errors: () => [],
          diagnostic: () => ({ duration: retry ? 15 : 120 }),
          children: { allTests: () => [{
            fullName: 'deterministic failure',
            result: () => ({ state: retry && mode === 'skipped' && file === stranded ? 'skipped' : file === stable ? 'failed' : 'passed' }),
          }] },
        });
        const specs = requested.map(moduleFor);
        if (!retry) writeFileSync('first-nonce', reporter.report.nonce);
        if (retry && mode === 'stale') reporter.report.nonce = readFileSync('first-nonce', 'utf8');
        if (!retry || mode !== 'missing') {
          reporter.onTestRunStart(specs);
          for (const spec of specs) {
            if ((!retry && spec.moduleId === resolve(stranded)) || (retry && mode === 'certificate-only')) continue;
            reporter.onTestModuleStart(spec);
            if (!retry || mode !== 'partial' || spec.moduleId !== resolve(stranded)) reporter.onTestModuleEnd(spec);
            if (retry && mode === 'duplicate') reporter.onTestModuleEnd(spec);
          }
          if (!retry || mode !== 'no-certificate') {
            reporter.onTestRunEnd(specs, retry && mode === 'reported-infra' ? [new Error('Worker exited unexpectedly')] : [], 'failed');
          }
          if (retry && mode === 'zero-bodies') {
            reporter.report.completed[stranded].tests = { passed: 0, failed: 0, skipped: 0 };
            reporter.save();
          }
        }
        console.error(${JSON.stringify(printedFailure)});
        if (retry && mode === 'infra-output') console.error('Error: [vitest-worker]: Timeout calling "onTaskUpdate"');
        if (retry && mode === 'resource') console.error('Error: spawn EAGAIN');
        process.exitCode = retry && mode === 'wrong-exit' ? 0 : 1;
        if (retry && mode === 'signal') process.kill(process.pid, 'SIGTERM');
        if (retry && mode === 'wrapped-signal') process.exitCode = 143;
        if (retry && mode === 'kill') setInterval(() => {}, 1000);
      }
    `,
  });
}

test("a rerun that ran none or only part of its requested files or carries another nonce records no fingerprints", async () => {
  const artifactDir = makeTestTempDir("baseline-incomplete-evidence-");
  for (const mode of ["none", "partial", "stale", "missing", "certificate-only", "no-certificate", "wrong-exit", "skipped", "zero-bodies", "extra", "duplicate"]) {
    const repo = protocolPeer(mode);
    const baseline = await captureBaseline(repo, { test: command }, { evidence: { artifactDir } });
    const entry = baseline.commands.test!;
    expect(invocations(repo).map(run => run.phase), mode).toEqual(["first", "list", "rerun"]);
    expect(entry, mode).toMatchObject({ infra: true, invalidCause: "infra", fingerprints: [], fileDurationSumMs: 240,
      recovery: { rerunFiles: 2, droppedFiles: 1, firstPassStrandedFiles: 1 } });
    expect(entry.exitCode, mode).toBeUndefined();
    expect(freshFailures(entry, printedFailure).forgiven, mode).toEqual([]);
  }
}, 60_000);

test("a rerun ended by a signal or a ceiling kill or carrying runner infrastructure evidence or an ordinary red beside resource exhaustion records no fingerprints", async () => {
  const artifactDir = makeTestTempDir("baseline-invalid-evidence-");
  const shell = git.sh;
  for (const [mode, cause] of [
    ["signal", "infra"], ["wrapped-signal", "infra"], ["kill", "ceiling-kill"], ["infra-output", "infra"],
    ["reported-infra", "infra"], ["resource", "resource-exhaustion"], ["no-budget", "infra"],
  ]) {
    const repo = protocolPeer(mode!);
    const armed = vi.spyOn(git, "sh").mockImplementation(async (cmd, cwd, timeout, opts) => {
      const result = await shell(cmd, cwd, mode === "kill" && cmd.includes(serialFlag) ? 2_000 : timeout, opts);
      return mode === "no-budget" ? { ...result, durationMs: CAPTURE_CEILING_MS } : result;
    });
    const baseline = await captureBaseline(repo, { test: command }, { evidence: { artifactDir } });
    armed.mockRestore();
    const entry = baseline.commands.test!;
    expect(entry, mode).toMatchObject({ infra: true, invalidCause: cause, fingerprints: [] });
    expect(entry.exitCode, mode).toBeUndefined();
    expect(freshFailures(entry, printedFailure).forgiven, mode).toEqual([]);
    const receipt = baseline.recoveryEvidenceReceipts?.test;
    if (mode === "no-budget") {
      expect(receipt).toBeUndefined();
      expect(entry.recovery?.rerunFiles).toBe(0);
      expect(invocations(repo).map(run => run.phase)).toEqual(["first"]);
    } else {
      expect(receipt?.termination.kind, mode).toBe(mode === "kill" ? "timeout" : mode === "signal" ? "signal" : "exit");
      expect(invocations(repo).map(run => run.phase)).toEqual(["first", "list", "rerun"]);
    }
  }
}, 60_000);

test("a command that is not a manifested vitest command keeps the base capture", async () => {
  const repo = makeRepo({ "run.sh": `printf '%s\\n' "${printedFailure}" >&2\nprintf '.' >> runs\nexit 1\n` });
  const baseline = await captureBaseline(repo, { test: "sh run.sh" }, { evidence: { artifactDir: makeTestTempDir("baseline-script-evidence-") } });
  expect(readFileSync(join(repo, "runs"), "utf8")).toBe(".");
  expect(baseline.commands.test).toMatchObject({ exitCode: 1, fingerprints: [printedFailure] });
  expect(baseline.commands.test?.recovery).toBeUndefined();
  expect(baseline.recoveryEvidenceReceipts).toBeUndefined();
});
