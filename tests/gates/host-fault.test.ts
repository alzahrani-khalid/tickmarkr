import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { hostFaultSignature } from "../../src/gates/host-fault.js";
import { readTestReport, verifyContinuedManifestReport, verifyManifestReport, type TestReport } from "../../src/gates/test-manifest.js";
import { testReporterSource } from "../../src/gates/test-reporter.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

const file = "parallel.test.ts";
const system = { name: "SystemError", message: "A system error occurred: uv_os_get_passwd returned ENOENT (no such file or directory)" };
const spawn = { name: "Error", message: "spawn node EAGAIN" };
const assertion = { name: "AssertionError", message: "expected 1 to equal 2" };

interface FailedModule {
  file: string;
  bodies?: Array<Record<string, unknown>[] | "passed" | "skipped">;
  moduleError?: Pick<Error, "name" | "message">;
}

async function reportForModules(fixtures: FailedModule[], nonce = file, title = "case") {
  const dir = makeTestTempDir("host-fault-");
  const path = join(dir, "report.json");
  const source = join(dir, "reporter.mjs");
  writeFileSync(source, testReporterSource({ path, nonce }));
  const Reporter = (await import(pathToFileURL(source).href)).default;
  const reporter = new Reporter();
  const modules = fixtures.map(({ file, bodies = [], moduleError }) => ({
    moduleId: join(reporter.cwd, file),
    state: () => "failed",
    children: { allTests: () => bodies.map((body, i) => ({
      fullName: `${title} ${i}`, result: () => typeof body === "string" ? { state: body } : { state: "failed", errors: body },
    })) },
    errors: () => moduleError ? [moduleError] : [],
  }));
  reporter.onTestRunStart(modules);
  for (const module of modules) {
    reporter.onTestModuleStart(module);
    reporter.onTestModuleEnd(module);
  }
  reporter.onTestRunEnd(modules, [], "failed");
  return readTestReport(path)!;
}

function reportFor(errorsByTest: Record<string, unknown>[][], moduleFile = file, title = "case") {
  return reportForModules([{ file: moduleFile, bodies: errorsByTest }], moduleFile, title);
}

const verify = (report: TestReport | undefined, manifest = [file]) =>
  verifyManifestReport({ manifest, nonce: file, exitCode: 1, report });

test("a test red in which one host fault signature covers strictly more than half of the failing tests is infrastructure with kind host fault", async () => {
  const diff = "é".repeat(3000);
  const report = await reportFor([
    [{ ...system, message: system.message + "\nsecond line", diff }],
    [{ ...system, message: system.message + "界".repeat(200) }],
    [assertion, assertion, assertion],
  ]);
  const { failureHeads, evidence, failures } = report.completed[file]!;
  expect(failureHeads![0]).toEqual(system);
  const bounded = failureHeads![1]!;
  expect(Buffer.byteLength(bounded.name + bounded.message)).toBeLessThanOrEqual(256);
  expect(bounded.message).toMatch(/界+$/);
  expect(evidence![0].truncated).toBe(true);
  expect(failures).toHaveLength(5);
  expect(verify(report)).toMatchObject({ kind: "infra", pass: false, meta: {
    classification: "infra", infra: true, kind: "host-fault", signature: "system:uv_os_get_passwd:ENOENT",
    matchingTests: 2, totalFailingTests: 3, failingTests: failures, failureEvidence: evidence,
  } });

  // Both allowed Error message forms identify the same errno, regardless of the command.
  const errno = await reportFor([[spawn], [{ name: "Error", message: "EAGAIN: resource temporarily unavailable" }], []]);
  expect(verify(errno).meta).toMatchObject({ kind: "host-fault", signature: "errno:EAGAIN", matchingTests: 2, totalFailingTests: 3 });
});

test("a red in which no single signature passes half of the failing tests stays a regression, at exact half and with two signatures that together pass it", async () => {
  const emfile = { name: "Error", message: "EMFILE: too many open files" };
  for (const errors of [
    [], // failed module with zero failed test bodies
    [[{ ...spawn, message: "spawn node ENOENT" }], [assertion]], // no signature
    [[spawn], [assertion], [assertion]], // below half
    [[spawn, spawn], [assertion]], // exactly half, even with two matching errors
    [[spawn], [emfile], [assertion]], // two distinct signatures on two of three tests
    [[system], [{ ...system, message: system.message.replace("ENOENT", "EINVAL") }]],
  ]) {
    expect(verify(await reportFor(errors))).toMatchObject({ kind: "work", pass: false, meta: { classification: "regression" } });
  }
});

test("an npm cache permission denial survives the runner report while other access errors and assertions stay behavioral", async () => {
  const cache = { name: "Error", message: "npm error Error: EACCES: permission denied, mkdir '/fixture/_cacache/tmp'" };
  const unrelated = { name: "Error", message: "EACCES: permission denied, mkdir '/fixture/output'" };
  expect(verify(await reportFor([[cache]])).meta).toMatchObject({
    classification: "infra", signature: "npm-cache:EACCES",
  });
  for (const error of [unrelated, assertion, { ...cache, name: "AssertionError" }]) {
    expect(verify(await reportFor([[error]])).meta.classification).toBe("regression");
  }
});

function continued(first: TestReport, retry: TestReport) {
  const manifest = [file, "single.test.ts"];
  first.requested = manifest;
  first.certificate!.errors = 1;
  first.certificate!.diagnostics = ['Error: [vitest-worker]: Timeout calling "onTaskUpdate"'];
  return verifyContinuedManifestReport({ manifest, report: first, verdict: verify(first, manifest) },
    { manifest: ["single.test.ts"], nonce: "single.test.ts", exitCode: 1, report: retry });
}

test("a load failure and an afterAll failure keep a run with one host-fault test a regression", async () => {
  const report = await reportForModules([
    { file, bodies: [[spawn]] },
    { file: "load.test.ts", moduleError: new SyntaxError("Unexpected token") },
    { file: "hook.test.ts", bodies: ["passed"], moduleError: new Error("afterAll failed") },
  ]);
  expect(verify(report, report.requested)).toMatchObject({ kind: "work", pass: false, meta: {
    classification: "regression", failingTests: [
      `FAIL ${file} > case 0: spawn node EAGAIN`, "FAIL load.test.ts: Unexpected token", "FAIL hook.test.ts: afterAll failed",
    ],
  } });
});

test("a first-run host fault followed by a module load failure yields a combined regression", async () => {
  const first = await reportFor([[spawn]]);
  const retry = await reportForModules([{ file: "single.test.ts", moduleError: new SyntaxError("Unexpected token") }], "single.test.ts");
  expect(continued(first, retry)).toMatchObject({ kind: "work", pass: false, meta: {
    classification: "regression", failingFiles: [file, "single.test.ts"],
  } });
});

test("a failed module with no failed bodies adds one headless failure in either module order", async () => {
  const loadFailure = { file: "load.test.ts", moduleError: new Error("module failed to load") };
  for (const count of [2, 5]) {
    const matches = { file, bodies: Array.from({ length: count }, () => [spawn]) };
    for (const modules of [[loadFailure, matches], [matches, loadFailure]]) {
      const report = await reportForModules(modules);
      expect(verify(report, report.requested)).toMatchObject({ kind: "infra", pass: false, meta: {
        classification: "infra", infra: true, kind: "host-fault", signature: "errno:EAGAIN",
        matchingTests: count, totalFailingTests: count + 1,
      } });
    }
  }
});

test("a hook-failed module with five skipped bodies adds one failure, with the hook's own error, to the host-fault majority", async () => {
  const hookFile = "hook.test.ts";
  const report = await reportForModules([
    { file, bodies: [[system], [system], [system], [system], [system], [system], [assertion]] },
    { file: hookFile, moduleError: system, bodies: ["skipped", "skipped", "skipped", "skipped", "skipped"] },
  ]);
  expect(report.completed[hookFile]).toMatchObject({ status: "failed", tests: { passed: 0, failed: 0, skipped: 5 } });
  expect(report.completed[hookFile]!.failureHeads).toEqual([system]);
  expect(verify(report, report.requested)).toMatchObject({ kind: "infra", pass: false, meta: {
    classification: "infra", infra: true, kind: "host-fault", signature: "system:uv_os_get_passwd:ENOENT",
    matchingTests: 7, totalFailingTests: 8,
  } });
});

test("a continuation with only a zero-body failure adds one headless failure to the first-run majority", async () => {
  const first = await reportFor([[system], [system], [system], [system], [system], [system], [assertion]]);
  expect(verify(first).meta).toMatchObject({ kind: "host-fault", matchingTests: 6, totalFailingTests: 7 });
  const retry = await reportForModules([{ file: "single.test.ts", moduleError: new SyntaxError("Unexpected token") }], "single.test.ts");
  expect(continued(first, retry)).toMatchObject({ kind: "infra", pass: false, meta: {
    classification: "infra", infra: true, kind: "host-fault", signature: "system:uv_os_get_passwd:ENOENT",
    matchingTests: 6, totalFailingTests: 8, failingFiles: [file, "single.test.ts"],
  } });
});

test("a red made only of zero-body failed modules stays a regression even with stray heads", async () => {
  const report = await reportForModules([
    { file: "load.test.ts", moduleError: new SyntaxError("Unexpected token") },
    { file: "hook.test.ts", moduleError: system, bodies: ["skipped"] },
  ]);
  expect(verify(report, report.requested)).toMatchObject({ kind: "work", pass: false, meta: { classification: "regression" } });

  // More heads than failures prove nothing.
  for (const completion of Object.values(report.completed)) completion.failureHeads = [system, system];
  expect(verify(report, report.requested)).toMatchObject({ kind: "work", pass: false, meta: { classification: "regression" } });

  // v2.51.0: when the machine broke what every one of them needed, it is not the work.
  const starved = await reportForModules([{ file: "a.test.ts", moduleError: spawn }, { file: "b.test.ts", moduleError: spawn, bodies: ["skipped"] }]);
  expect(verify(starved, starved.requested)).toMatchObject({ kind: "infra", pass: false, meta: { infra: true, kind: "host-fault" },
    details: "the machine stopped 2 test files, which says nothing about the work:\na.test.ts: spawn node EAGAIN\nb.test.ts: spawn node EAGAIN" });
});

test("an absent or invalid failed-body count prevents host-fault classification", async () => {
  const loadFile = "load.test.ts";
  const report = await reportForModules([
    { file, bodies: [[spawn], [spawn]] },
    { file: loadFile, moduleError: new SyntaxError("Unexpected token") },
  ]);
  const completion = report.completed[loadFile]!;
  for (const failed of [undefined, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    if (failed === undefined) delete completion.tests;
    else completion.tests = { passed: 0, failed, skipped: 0 };
    expect(verify(report, report.requested)).toMatchObject({ kind: "work", pass: false, meta: { classification: "regression" } });
  }
});

test("a signature with a majority of the first run alone and not of the first run and its continuation together stays a regression", async () => {
  const first = await reportFor([[system], [system], [assertion]]);
  expect(verify(first).meta).toMatchObject({ kind: "host-fault", matchingTests: 2, totalFailingTests: 3 });
  const retry = await reportFor([[assertion]], "single.test.ts");
  const outcome = continued(first, retry);
  expect(outcome).toMatchObject({ pass: false, kind: "work", meta: {
    classification: "regression", failingFiles: [file, "single.test.ts"],
    failureEvidence: [...first.completed[file]!.evidence!, ...retry.completed["single.test.ts"]!.evidence!],
  } });
  expect(outcome.meta.infra).toBeUndefined();
  expect(outcome.meta.kind).toBeUndefined();

  const majority = continued(await reportFor([[spawn], [assertion]]), await reportFor([[spawn]], "single.test.ts"));
  expect(majority).toMatchObject({ pass: false, kind: "infra", meta: {
    classification: "infra", kind: "host-fault", signature: "errno:EAGAIN", matchingTests: 2, totalFailingTests: 3,
  } });
});

test("a host fault phrase in a test title a later stack line or an assertion message never yields a head and a headless failure still counts in the total", async () => {
  const emfileAssertion = { name: "AssertionError", message: "EMFILE: too many open files" };
  const spawnAssertion = { name: "AssertionError", message: spawn.message };
  const report = await reportFor([
    [], [{ name: "Error", message: "ordinary\r\n" + spawn.message, stack: "Error: ordinary\n" + system.message }],
    [emfileAssertion, spawn], [spawnAssertion], [{ message: spawn.message }],
  ], file, system.message);
  const heads = report.completed[file]!.failureHeads!;
  expect(heads).toEqual([null, { name: "Error", message: "ordinary" }, emfileAssertion, spawnAssertion, null]);
  expect(heads.map(hostFaultSignature)).toEqual(Array(5).fill(undefined));
  expect(verify(report).kind).toBe("work");

  const half = await reportFor([[spawn], []]);
  expect(half.completed[file]!.failureHeads).toEqual([spawn, null]);
  expect(verify(half).meta.classification).toBe("regression");
  delete half.completed[file]!.failureHeads;
  expect(verify(half).meta.classification).toBe("regression");

  // The byte cut happens to end at EAGAIN, inside a longer unknown code.
  const nearMiss = await reportFor([[{ name: "Error", message: "spawn " + "x".repeat(238) + " EAGAINX" }]]);
  expect(nearMiss.completed[file]!.failureHeads![0]).toMatchObject({ truncated: true, message: expect.stringMatching(/ EAGAIN$/) });
  expect(verify(nearMiss).kind).toBe("work");
});

test("a red whose report is missing keeps the existing infrastructure result", async () => {
  const missing = verify(undefined);
  expect(missing.kind).toBe("fail-closed");
  expect(missing.pass).toBe(false);
  expect(missing.meta).toEqual({ classification: "infra", infra: true, missingReport: true });
  const uncertified = await reportFor([[system]]);
  delete uncertified.certificate;
  expect(verify(uncertified)).toMatchObject({ kind: "infra", pass: false,
    meta: { classification: "infra", infra: true, missingCertificate: true } });
  expect(verify(uncertified).meta.kind).toBeUndefined();
});
