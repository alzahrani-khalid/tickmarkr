import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { captureBaseline, freshFailures } from "../../src/gates/baseline.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

const failure = "FAIL sample.test.ts > transient failure";
const passed = "Test Files  1 passed (1)";

async function capture(mode: "missing" | "stale" | "malformed" | "valid", firstExit: 0 | 1) {
  const repo = makeRepo({ "vitest.mjs": `
    import { writeFileSync } from 'node:fs';
    const file = 'sample.test.ts';
    if (process.argv[2] === 'list') {
      console.log(JSON.stringify([{ file }]));
    } else {
      const rerun = process.argv.includes('--poolOptions.forks.singleFork');
      const code = rerun ? 0 : ${firstExit};
      const mode = ${JSON.stringify(mode)};
      const option = process.argv.find(a => a.startsWith('--reporter=') && a.endsWith('.mjs'));
      const reporter = new (await import(option.slice('--reporter='.length))).default();
      if (mode === 'malformed') writeFileSync(reporter.path, '{');
      else if (mode !== 'missing') {
        writeFileSync(reporter.path, JSON.stringify({
          nonce: mode === 'stale' ? 'previous-run' : reporter.report.nonce,
          requested: [file], started: { [file]: 1 },
          completed: { [file]: { at: 2, status: code ? 'failed' : 'passed', tests: { passed: 1 - code, failed: code, skipped: 0 } } },
          certificate: { at: 3, exitCode: code },
        }));
      }
      console.log(code ? ${JSON.stringify(failure)} : ${JSON.stringify(passed)});
      process.exitCode = code;
    }` });
  const artifactDir = makeTestTempDir("baseline-receipts-");
  const baseline = await captureBaseline(repo, { test: "node vitest.mjs run" }, { evidence: { artifactDir } });
  return { baseline, artifactDir };
}

test("a manifested command whose report is missing records an invalid capture despite red runner output", async () => {
  const { baseline, artifactDir } = await capture("missing", 1);
  const first = baseline.evidenceReceipts!.test!;
  expect(first.termination).toMatchObject({ kind: "exit", exitCode: 1 });
  expect(readFileSync(join(artifactDir, first.stdout.path), "utf8")).toContain(failure);
  const entry = baseline.commands.test!;
  expect(entry).toMatchObject({ infra: true, invalidCause: "infra", fingerprints: [] });
  expect(entry).not.toHaveProperty("exitCode");
  expect(freshFailures(entry, failure)).toMatchObject({ forgiven: [], failing: [failure] });
  expect(baseline.recoveryEvidenceReceipts?.test).toBeUndefined();
});

test("a manifested command that exits zero with no reporter record records an invalid capture", async () => {
  for (const mode of ["missing", "stale", "malformed"] as const) {
    const { baseline } = await capture(mode, 0);
    expect(baseline.evidenceReceipts?.test?.termination, mode).toMatchObject({ kind: "exit", exitCode: 0 });
    expect(baseline.commands.test, mode).toMatchObject({ infra: true, invalidCause: "infra", fingerprints: [] });
    expect(baseline.commands.test, mode).not.toHaveProperty("exitCode");
    expect(baseline.recoveryEvidenceReceipts?.test, mode).toBeUndefined();
  }
});

test("a recovered capture keeps the receipt of its first run and of its rerun", async () => {
  const { baseline, artifactDir } = await capture("valid", 1);
  expect(baseline.commands.test).toMatchObject({ exitCode: 0, fingerprints: [], recovery: { rerunFiles: 1 } });
  const first = baseline.evidenceReceipts!.test!;
  const rerun = baseline.recoveryEvidenceReceipts!.test!;
  expect(first.nonce).toBe(first.invocationId);
  expect(rerun.nonce).toBe(rerun.invocationId);
  expect(first.invocationId).not.toBe(rerun.invocationId);
  expect(first.termination).toMatchObject({ kind: "exit", exitCode: 1 });
  expect(rerun.termination).toMatchObject({ kind: "exit", exitCode: 0 });
  expect(readFileSync(join(artifactDir, first.stdout.path), "utf8")).toContain(failure);
  expect(readFileSync(join(artifactDir, rerun.stdout.path), "utf8")).toContain(passed);
});
