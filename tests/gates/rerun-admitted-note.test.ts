import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { resetCalmWindowForTests, setCalmWindowForTests } from "../../src/gates/baseline.js";
import { resetLoadProviderForTests, runGates, setLoadProviderForTests, type GateContext } from "../../src/gates/run-gates.js";
import { discoverTestManifest, evaluateManifestedTest, type ManifestGateOutcome } from "../../src/gates/test-manifest.js";
import { validateGraph } from "../../src/graph/schema.js";
import { gitHead, shGitOk } from "../../src/run/git.js";
import { Journal } from "../../src/run/journal.js";
import type { GateEvidenceReceipt } from "../../src/run/protocol.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

vi.mock("../../src/gates/test-manifest.js", async (original) => ({
  ...await original<typeof import("../../src/gates/test-manifest.js")>(),
  discoverTestManifest: vi.fn(),
  evaluateManifestedTest: vi.fn(),
}));

const evaluate = vi.mocked(evaluateManifestedTest);
const discover = vi.mocked(discoverTestManifest);
const noteName = "test-rerun-admitted";
const files = ["tests/a.test.ts"];
const task = validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks: [
  { id: "T1", title: "test rerun", goal: "verify", shape: "implement", complexity: 3, acceptance: ["a"], files: ["**"],
    gates: ["build", "test", "lint", "evidence", "scope"] },
] }).tasks[0];

function receipt(invocationId: string, exitCode: number): GateEvidenceReceipt {
  const artifact = { path: "output.txt", availability: "missing", sha256: null, retainedBytes: 0, droppedBytes: 0, truncated: false } as const;
  return {
    invocationId,
    subject: { runId: "standalone", taskId: task.id, attempt: null, gate: "test", subjectCommit: null },
    termination: { kind: "exit", exitCode, signal: null, timedOut: false },
    availability: "missing", redaction: { material: false }, stdout: artifact, stderr: artifact,
  };
}

const listingReceipt = receipt("first-listing", 0);
const firstReceipt = receipt("first-payload", 1);
const finalReceipt = receipt("second-payload", 0);
const infra: ManifestGateOutcome = {
  pass: false, kind: "infra", details: "Error: spawn EAGAIN", classification: "infra", exitCode: 1,
  reportPath: "/reports/first.json", phaseCapacities: [],
  meta: { infra: true, classification: "infra", nonce: "first-job", manifest: files },
  evidenceReceipt: firstReceipt, evidenceReceipts: [listingReceipt, firstReceipt],
};
const green: ManifestGateOutcome = {
  pass: true, kind: "pass", details: "complete", exitCode: 0, reportPath: "/reports/final.json", phaseCapacities: [],
  meta: { nonce: "second-job", manifest: files },
  evidenceReceipt: finalReceipt, evidenceReceipts: [finalReceipt],
};

beforeEach(() => {
  setCalmWindowForTests({ loadProvider: () => 0 });
  setLoadProviderForTests(() => 0);
  vi.stubEnv("npm_config_ignore_scripts", "true");
  discover.mockResolvedValue({ files, listing: "vitest list", separator: "", listingExit: 0,
    listingStdout: "", evidenceReceipt: listingReceipt, evidenceReceipts: [listingReceipt] });
});

afterEach(() => {
  evaluate.mockReset();
  discover.mockReset();
  resetCalmWindowForTests();
  resetLoadProviderForTests();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function fixture() {
  const repo = makeRepo({ [files[0]!]: "export {};\n" });
  const baseRef = await gitHead(repo);
  writeFileSync(join(repo, files[0]!), "export const work = true;\n");
  await shGitOk("git add -A && git commit --no-gpg-sign -m work", repo);
  const commit = await gitHead(repo);
  const runId = "run-rerun-admitted-note";
  const journalRoot = makeTestTempDir("rerun-journal-");
  const journal = Journal.create(journalRoot, runId);
  const journalGate: NonNullable<GateContext["onGate"]> = (event) => {
    if (event.gate !== "test") return;
    if (event.phase === "note") journal.append(event.name, task.id, event.payload);
    if (event.phase === "end") {
      const { pass, details, meta } = event.result;
      journal.append("gate-result", task.id, { gate: event.gate, commit, pass, details,
        nonce: meta?.nonce, ...(meta?.infra === true ? { infra: true } : {}) });
    }
  };
  const run = (options: Pick<GateContext, "onGate" | "authorizeInfraRetry"> = {}) => runGates(task, {
    worktree: repo, baseRef, commands: { test: "vitest run" },
    baseline: { commands: { test: { exitCode: 0, fingerprints: [] } } },
    author: { adapter: "fake", model: "fake", channel: "sub", tier: "frontier" }, channels: [], adapters: [],
    result: { ok: true, summary: "", deviations: [], raw: "" }, cfg: structuredClone(DEFAULT_CONFIG),
    ...options,
  });
  const notes = () => journal.read().filter((row) => row.event === noteName);
  return { run, journal, journalGate, notes, commit, reopen: () => Journal.open(journalRoot, runId) };
}

test("an admitted infrastructure rerun journals one note with its nonce disposition and manifest count before the second launch", async () => {
  const f = await fixture();
  const authorizeInfraRetry = vi.fn(() => true);
  const onGate: NonNullable<GateContext["onGate"]> = async (event) => {
    if (event.phase === "note" && event.name === noteName) {
      expect(authorizeInfraRetry).toHaveBeenCalledTimes(1);
      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(event.result).toBeUndefined();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await f.journalGate(event);
  };
  evaluate.mockResolvedValueOnce(infra).mockImplementationOnce(async () => {
    expect(f.journal.read().map((row) => row.event)).toEqual([noteName]);
    expect(f.notes()[0]?.data).toEqual({
      nonce: "first-job", disposition: "infrastructure", classification: "infra", reportPath: "/reports/first.json",
      manifestFiles: 1, wallMs: expect.any(Number), receiptInvocationIds: ["first-listing", "first-payload"],
    });
    expect(f.notes()[0]?.data.wallMs).toBeGreaterThanOrEqual(0);
    return green;
  });
  const { results } = await f.run({ onGate, authorizeInfraRetry });
  expect(evaluate).toHaveBeenCalledTimes(2);
  expect(f.journal.read().map((row) => row.event)).toEqual([noteName, "gate-result"]);
  expect(f.journal.read()[1]?.data).toMatchObject({ gate: "test", pass: true, nonce: "second-job" });
  expect(results.filter((result) => result.gate === "test")).toMatchObject([
    { pass: true, meta: { runnerInfraRerun: { firstReportPath: f.notes()[0]?.data.reportPath } } },
  ]);
});

test("a timeout-shaped behavioral rerun with no authorization hook journals its note as a behavioral remeasure", async () => {
  const f = await fixture();
  evaluate.mockResolvedValueOnce({ ...infra, kind: "work", classification: "regression",
    details: "Error: Test timed out in 20000ms.\nError: [vitest-worker]: Timeout calling \"onTaskUpdate\"",
    meta: { nonce: "first-job", manifest: files, classification: "regression" } }).mockResolvedValueOnce(green);
  const { results } = await f.run({ onGate: f.journalGate });
  expect(evaluate).toHaveBeenCalledTimes(2);
  expect(f.notes().map((row) => row.data)).toMatchObject([
    { nonce: "first-job", disposition: "timeout-shaped behavioral", classification: "regression" },
  ]);
  expect(results.find((result) => result.gate === "test")?.meta?.remeasured).toMatchObject({ count: 1 });
});

test("a first job that failed before a structured nonce and manifest existed journals its note with a null nonce and a null manifest count", async () => {
  const f = await fixture();
  evaluate.mockResolvedValueOnce({ ...infra, meta: { infra: true, classification: "infra", manifestDiscoveryFailed: true },
    details: 'discovery failed: nonce "from-stdout", manifestFiles: 99', evidenceReceipt: undefined,
    evidenceReceipts: undefined }).mockResolvedValueOnce(green);
  await f.run({ onGate: f.journalGate, authorizeInfraRetry: () => true });
  expect(f.notes().map((row) => row.data)).toMatchObject([
    { nonce: null, manifestFiles: null, reportPath: "/reports/first.json", receiptInvocationIds: [] },
  ]);
});

test("a denied or conclusive first job journals no note while an admitted one in the same test journals one", async () => {
  for (const mode of ["denied", "conclusive", "busy", "admitted"]) {
    const f = await fixture();
    evaluate.mockReset();
    evaluate.mockResolvedValueOnce(mode === "conclusive" ? green : infra).mockResolvedValueOnce(green);
    setCalmWindowForTests({ loadProvider: () => mode === "busy" ? 100 : 0, calmLoad: () => 1, maxWaitMs: 1, pollMs: 1 });
    const authorizeInfraRetry = vi.fn(() => mode !== "denied");
    await f.run({ onGate: f.journalGate, authorizeInfraRetry });
    expect(f.notes(), mode).toHaveLength(mode === "admitted" ? 1 : 0);
    expect(evaluate, mode).toHaveBeenCalledTimes(mode === "admitted" ? 2 : 1);
    expect(authorizeInfraRetry, mode).toHaveBeenCalledTimes(mode === "busy" || mode === "conclusive" ? 0 : 1);
  }
});

test("the returned final result is byte-equal with and without the note sink attached", async () => {
  const f = await fixture();
  const finalInfra = { ...infra, reportPath: "/reports/final.json", meta: { ...infra.meta, nonce: "second-job" } };
  vi.useFakeTimers({ toFake: ["Date"] });
  evaluate.mockResolvedValueOnce(infra).mockResolvedValueOnce(finalInfra)
    .mockResolvedValueOnce(infra).mockResolvedValueOnce(finalInfra);
  const authorizeInfraRetry = () => true;
  const without = await f.run({ authorizeInfraRetry });
  const withSink = await f.run({ authorizeInfraRetry, onGate: f.journalGate });
  expect(evaluate).toHaveBeenCalledTimes(4);
  expect(f.notes()).toHaveLength(1);
  expect(JSON.stringify(withSink)).toBe(JSON.stringify(without));
});

test("the resume replay settles no gate from a journal holding only the note while the same journal plus the final row settles the test gate", async () => {
  const f = await fixture();
  evaluate.mockResolvedValueOnce(infra).mockImplementationOnce(async () => {
    const journal = f.reopen();
    expect(journal.read().map((row) => row.event)).toEqual([noteName]);
    expect(journal.replayCurrentAttemptGateResults().has(task.id)).toBe(false);
    return green;
  });
  await f.run({ onGate: f.journalGate, authorizeInfraRetry: () => true });
  const journal = f.reopen();
  expect(journal.read().map((row) => row.event)).toEqual([noteName, "gate-result"]);
  expect(journal.replayCurrentAttemptGateResults().get(task.id)).toEqual({
    commit: f.commit, results: new Map([["test", true]]),
  });
});
