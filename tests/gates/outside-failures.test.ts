import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { captureBaseline, compareToBaseline } from "../../src/gates/baseline.js";
import { limitOf, missedLimits } from "../../src/gates/coverage-limit.js";
import { oneWorker, readTestReport, verifyManifestReport } from "../../src/gates/test-manifest.js";
import { testReporterSource } from "../../src/gates/test-reporter.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// v2.51.0: what a red run of Vitest says beside its failed tests.
const FILE = "a.test.ts";
type Failure = { name: string; message: string };
const error = (message: string, name = "Error"): Failure => ({ name, message });

/** The report of one file, written as Vitest 4 and later drive the reporter: they name also a file that did not load. */
async function report({ load = [], hooks = [], passed = 0 }: { load?: Failure[]; hooks?: Failure[]; passed?: number }) {
  const dir = makeTestTempDir("outside-"), path = join(dir, "report.json"), source = join(dir, "reporter.mjs");
  writeFileSync(source, testReporterSource({ path, nonce: "n" }));
  const reporter = new (await import(pathToFileURL(source).href)).default();
  const module = { moduleId: join(reporter.cwd, FILE), state: () => "failed", errors: () => load, project: { name: "" },
    children: { allSuites: () => [{ fullName: "db", errors: () => hooks }], allTests: () => Array.from({ length: passed }, (_, i) => ({ fullName: `t${i}`, result: () => ({ state: "passed" }) })) } };
  reporter.onTestRunStart([module]);
  reporter.onTestModuleStart(module);
  reporter.onTestModuleEnd(module);
  reporter.onTestRunEnd([module], [], "failed");
  const written = readTestReport(path)!;
  return { written, verdict: verifyManifestReport({ manifest: [FILE], nonce: "n", exitCode: 1, report: written }) };
}

test("a file that the machine kept from loading asks for another run, however Vitest reports it", async () => {
  for (const message of ['[vitest-worker]: Timeout calling "onTaskUpdate"', "[vitest-pool]: Timeout starting forks runner.", "[birpc] rpc is closed, cannot call",
    "JavaScript heap out of memory", "Worker exited unexpectedly", "ENOSPC: no space left on device, write", "spawn node EAGAIN"]) {
    expect({ message, ...(await report({ load: [error(message)] })).verdict }).toMatchObject({ message, kind: "infra", pass: false, meta: { kind: "host-fault" }, details: `the machine stopped a test file, which says nothing about the work:\n${FILE}: ${message}` });
    expect({ message, ...(await report({ hooks: [error(message)], passed: 1 })).verdict }).toMatchObject({ message, kind: "infra", pass: false });
  }
  for (const message of ["Failed to resolve import './errors/ENOSPC.js' from 'a.test.ts'. Does the file exist?", "connect ECONNREFUSED 127.0.0.1:5432"])
    expect((await report({ load: [error(message)] })).verdict).toMatchObject({ kind: "work", meta: { failingTests: [`FAIL ${FILE}: ${message}`], failingFiles: [FILE] } });
});

test("each error of a suite is a failure of its own", async () => {
  const { written } = await report({ hooks: [error("setup"), error("cleanup")], passed: 1 });
  expect(written.completed[FILE]!.outside).toEqual(["setup", "cleanup"].map((message) => ({ project: "", file: FILE, title: "db", messages: [message] })));
});

test("the limits on coverage are read as every Vitest prints them, and not from what a test prints", () => {
  const lines = ["ERROR: Coverage for lines (33.33%) does not meet global threshold (90%)", 'ERROR: Coverage for branches (0%) does not meet "src/**.ts" threshold (50%)',
    "ERROR: Coverage for lines (10%) does not meet global threshold (90%) for src/a.ts", "ERROR: Uncovered statements (12) exceed global threshold (3)"];
  expect(missedLimits(`\u001b[31m${lines[0]}\u001b[39m\nTests 3 passed\n${lines.join("\n")}\n`)).toEqual(lines);
  expect(lines.map(limitOf)).toEqual(["Coverage for lines does not meet global threshold (90%)", 'Coverage for branches does not meet "src/**.ts" threshold (50%)',
    "Coverage for lines does not meet global threshold (90%) for src/a.ts", "Uncovered statements exceed global threshold (3)"]);
  expect(missedLimits(`stdout | a.test.ts > prints it\n${lines[0]}\n\n ✓ a.test.ts (1 test)\nERROR: Coverage was not measured\n`)).toEqual([]);
});

test("a limit on coverage counts only where all else went well", async () => {
  const at = Date.now(), missed = ["ERROR: Coverage for lines (1%) does not meet global threshold (90%)"];
  const green = { nonce: "n", requested: [FILE, "b.test.ts"], started: { [FILE]: at, "b.test.ts": at },
    completed: Object.fromEntries([FILE, "b.test.ts"].map((file) => [file, { at, status: "passed" as const, tests: { passed: 1, failed: 0, skipped: 0 } }])), certificate: { at, exitCode: 0, errors: 0, suiteErrors: 0, diagnostics: [] } };
  const input = { manifest: [FILE, "b.test.ts"], nonce: "n", exitCode: 1, report: green, missed };
  expect(verifyManifestReport(input)).toMatchObject({ kind: "work", pass: false, meta: { failingTests: missed } });
  expect(verifyManifestReport({ ...input, missed: [] })).toMatchObject({ kind: "fail-closed", meta: { infra: true } });
  expect(verifyManifestReport({ ...input, exitCode: 137 })).toMatchObject({ kind: "fail-closed", meta: { infra: true } });
  expect(verifyManifestReport({ ...input, exitCode: 0 })).toMatchObject({ pass: true });
  expect(verifyManifestReport({ ...input, manifest: [FILE, "b.test.ts", "c.test.ts"] })).toMatchObject({ kind: "infra", meta: { file: "c.test.ts" } });
});

function installed(version: string, script: string, runner = "") {
  const repo = makeRepo({ ".gitignore": "node_modules/\n", "package.json": JSON.stringify({ scripts: { test: script } }) });
  for (const dir of [".bin", "vitest"]) mkdirSync(join(repo, "node_modules", dir), { recursive: true });
  writeFileSync(join(repo, "node_modules/vitest/package.json"), JSON.stringify({ version }));
  writeFileSync(join(repo, "node_modules/.bin/vitest"), runner, { mode: 0o755 });
  return repo;
}

test("one worker for a second look is asked for once, and in the words of the installed Vitest", () => {
  for (const [version, script, asked] of [
    ["3.2.7", "vitest run", " --pool=forks --poolOptions.forks.singleFork --no-file-parallelism"],
    ["5.1.2", "vitest run", " --pool=forks --no-file-parallelism"],
    ["3.2.7", "vitest run --pool=forks --no-file-parallelism", " --poolOptions.forks.singleFork"],
    ["4.1.12", "vitest run --pool threads", " --no-file-parallelism"],
  ] as const) expect({ version, script, asked: oneWorker("npm test", installed(version, script)) }).toEqual({ version, script, asked });
});

test("the bare name of a Vitest before 3 starts the one of the project, at the base and in the check", async () => {
  const repo = installed("2.1.9", "", "#!/bin/sh\necho 'Tests  1 passed (1)'\n");
  const baseline = await captureBaseline(repo, { test: "vitest run" });
  expect(baseline.commands.test).toMatchObject({ exitCode: 0 });
  expect(await compareToBaseline(repo, { test: "vitest run" }, baseline, ["test"])).toMatchObject([{ gate: "test", pass: true }]);
}, 60_000);
