import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as baselines from "../../src/gates/baseline.js";
import { graphDefinitionHash, loadGraph } from "../../src/graph/graph.js";
import {
  resetLiveSuiteCountForTests, resetSuiteWaitCeilingForTests, runDaemon,
  setLiveSuiteCountForTests, setSuiteWaitCeilingForTests,
} from "../../src/run/daemon.js";
import { deriveForkCap, FORK_CAP_ENV, gitHead, runWithVerificationBudget, shGitOk } from "../../src/run/git.js";
import { resetHostLatencySampleForTests, setHostLatencySampleForTests } from "../../src/run/host-health.js";
import { Journal } from "../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const publication = vi.hoisted(() => ({ beforeRename: undefined as ((path: string) => void) | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const renameSync: typeof actual.renameSync = (from, to) => {
    publication.beforeRename?.(String(to));
    actual.renameSync(from, to);
  };
  return { ...actual, renameSync };
});
vi.mock("node:os", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:os")>(),
  availableParallelism: () => 24,
}));

const oldCapacity = { forkCap: 2, cores: availableParallelism() };
const newCapacity = { forkCap: 4, cores: availableParallelism() };
const command = "sh run.sh";
const red = "FAIL tests/a.test.ts > existing red";
const capture = baselines.captureBaseline;

beforeEach(() => {
  vi.stubEnv(FORK_CAP_ENV, String(newCapacity.forkCap));
  setLiveSuiteCountForTests(async () => 0);
  setHostLatencySampleForTests(async () => 10);
});
afterEach(() => {
  publication.beforeRename = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetLiveSuiteCountForTests();
  resetSuiteWaitCeilingForTests();
  resetHostLatencySampleForTests();
});

async function fixture(label: string, options: {
  stamped?: boolean; parked?: boolean; recorded?: string; effective?: string; repair?: boolean;
} = {}) {
  const { repo, fake } = setupRepo(
    [T("T1", { status: options.parked ? "human" : "pending", files: ["src/b.ts"],
      acceptance: [{ oracle: "command", command: "grep -q 'b = 2' src/b.ts" }],
      gates: ["build", "lint", "evidence", "scope", "test", ...(options.repair ? ["acceptance"] : [])] })],
    { tasks: { T1: [{ shell: `echo 'export const b = 2;' > src/b.ts && ${COMMIT} work`, result: { ok: true, summary: "work" } }] } },
    `gates: { test: "${options.effective ?? command}" }\n`,
  );
  await shGitOk(`mkdir -p src tests
    echo 'export const b = 1;' > src/b.ts
    echo '// unrelated fixture' > tests/a.test.ts
    echo 'import { b } from "../src/b.js"; void b;' > tests/b.test.ts
    cat > run.sh <<'SH'
#!/bin/sh
case "$PWD" in
  */baseline-recapture-*) if [ -f head-only.txt ]; then exit 0; fi ;;
esac
case " $* " in
  "  "|*" tests/a.test.ts "*) echo '${red}'; echo 'AssertionError: expected one to be two'; exit 1 ;;
esac
exit 0
SH
    chmod +x run.sh
    ln -s run.sh jest
    ${COMMIT} fixture`, repo);
  const baseRef = await gitHead(repo);
  const baseline = await runWithVerificationBudget(oldCapacity, () => capture(repo, { test: command }));
  expect(baseline.commands.test).toMatchObject({ exitCode: 1, capacity: oldCapacity });
  if (options.stamped === false) delete baseline.commands.test!.capacity;
  const journal = Journal.create(repo, `run-capacity-${label}`);
  journal.append("run-start", undefined, {
    baseRef, commands: { test: options.recorded ?? command }, graphDefinitionHash: graphDefinitionHash(loadGraph(repo)),
  });
  if (options.repair) journal.append("gate-result", "T1", {
    gate: "test", pass: false, details: red, disposition: "behavioral",
    commit: baseRef, failingFiles: ["tests/a.test.ts"], selectionDecision: { scope: "full" },
  });
  const path = join(journal.dir, "baseline.json");
  const bytes = JSON.stringify(baseline, null, 1) + "\n";
  writeFileSync(path, bytes);
  const rows = (event: string) => journal.read().filter(e => e.event === event);
  return {
    repo, baseRef, journal, path, bytes, rows,
    archive: (k: number) => join(journal.dir, `baseline.superseded-${k}.json`),
    resume: (concurrency?: number) => runDaemon(repo, { runId: journal.runId, resume: true, adapters: [fake], concurrency }),
  };
}

test("a resume at another valid fork cap journals one capacity mismatch row naming both caps and the archive before any gate reads the baseline", async () => {
  const f = await fixture("order");
  vi.spyOn(baselines, "captureBaseline").mockImplementation(async (...args) => {
    expect(f.rows("baseline-capacity-mismatch").map(e => e.data)).toEqual([{
      baselineCapacity: oldCapacity, currentCapacity: newCapacity, archive: "baseline.superseded-1.json", remedy: "recapture",
      consequence: "evidence stamped at another capacity is not forgiven, cached or replayed, and no covering leg is admitted",
    }]);
    expect(f.rows("gate-result")).toEqual([]);
    expect(readFileSync(f.path, "utf8")).toBe(f.bytes);
    expect(existsSync(f.archive(1))).toBe(false);
    return capture(...args);
  });
  const summary = await f.resume();
  expect(summary.done, JSON.stringify(f.rows("gate-result").map(e => e.data.details))).toEqual(["T1"]);
  const events = f.journal.read();
  const published = events.findIndex(e => e.event === "baseline-recapture-complete");
  expect(published).toBeGreaterThan(events.findIndex(e => e.event === "baseline-capacity-mismatch"));
  expect(published).toBeLessThan(events.findIndex(e => e.event === "phase-start" && e.data.gate));
  expect(f.rows("baseline-capacity-mismatch")).toHaveLength(1);
}, 60_000);

test("the mismatched resume publishes a pristine recapture only when its measured cap equals the proposed cap after archiving the old bytes and otherwise keeps the old capture with a row naming the measured cap", async () => {
  for (const mode of ["free", "reuse", "unpublished"] as const) {
    const f = await fixture(mode, { parked: true });
    writeFileSync(f.archive(1), "other bytes");
    if (mode === "reuse") writeFileSync(f.archive(3), f.bytes);
    writeFileSync(join(f.repo, "head-only.txt"), "moved HEAD\n");
    await shGitOk(`${COMMIT} moved`, f.repo);
    const archive = mode === "reuse" ? 3 : 2;
    let publications = 0;
    publication.beforeRename = path => {
      if (path !== f.path) return;
      publications++;
      expect(readFileSync(f.path, "utf8")).toBe(f.bytes);
      expect(readFileSync(f.archive(archive), "utf8")).toBe(f.bytes);
    };
    const measuredCapacity = mode === "unpublished" ? { ...newCapacity, forkCap: 3 } : newCapacity;
    const spy = vi.spyOn(baselines, "captureBaseline").mockImplementation(async (cwd, ...args) => {
      expect(cwd).not.toBe(f.repo);
      expect(await gitHead(cwd)).toBe(f.baseRef);
      expect(readFileSync(f.path, "utf8")).toBe(f.bytes);
      expect(existsSync(f.archive(2))).toBe(false);
      return runWithVerificationBudget(measuredCapacity, () => capture(cwd, ...args));
    });
    await f.resume();
    expect(publications).toBe(mode === "unpublished" ? 0 : 1);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect(readFileSync(f.archive(1), "utf8")).toBe("other bytes");
    if (mode === "unpublished") {
      expect(readFileSync(f.path, "utf8")).toBe(f.bytes);
      expect(existsSync(f.archive(2))).toBe(false);
      expect(f.rows("baseline-recapture-unpublished").map(e => e.data)).toEqual([
        expect.objectContaining({ measuredCapacity, currentCapacity: newCapacity }),
      ]);
      expect(f.rows("baseline-recapture-complete")).toEqual([]);
    } else {
      expect(readFileSync(f.archive(archive), "utf8")).toBe(f.bytes);
      expect(existsSync(f.archive(2))).toBe(mode === "free");
      expect(f.rows("baseline-capacity-mismatch")[0]?.data.archive).toBe(`baseline.superseded-${archive}.json`);
      expect(JSON.parse(readFileSync(f.path, "utf8"))).toMatchObject({
        provenance: { baseRef: f.baseRef }, commands: { test: { capacity: newCapacity, exitCode: 1 } },
      });
      expect(f.rows("baseline-recapture-complete")).toHaveLength(1);
      expect(f.rows("baseline-recapture-unpublished")).toEqual([]);
    }
  }
}, 60_000);

test("a host failure before the recapture publishes keeps the old baseline byte-equal and fails the run close instead of parking it", async () => {
  const f = await fixture("host", { parked: true });
  setHostLatencySampleForTests(async () => null);
  setSuiteWaitCeilingForTests(0);
  await expect(f.resume()).rejects.toThrow("host latency remained degraded or unreadable");
  expect(f.rows("baseline-recapture-start")).toHaveLength(1);
  expect(f.rows("baseline-recapture-complete")).toEqual([]);
  expect(f.rows("run-end").map(e => e.data)).toEqual([expect.objectContaining({ fatal: true, phase: "baseline" })]);
  expect(readFileSync(f.path, "utf8")).toBe(f.bytes);
  expect(existsSync(f.archive(1))).toBe(false);
}, 60_000);

test("a mismatched resume whose commands changed or are masked journals the row with a null archive and no recapture and forgives no matching red when admission runs at the old cap", async () => {
  vi.stubEnv(FORK_CAP_ENV, undefined);
  const others = 3; // each suite gets an equal share, whatever the run's own count is
  setLiveSuiteCountForTests(async () => others);
  setSuiteWaitCeilingForTests(0);
  const concurrency = 1;
  expect(deriveForkCap(others + 1)).toBe(oldCapacity.forkCap);
  const spy = vi.spyOn(baselines, "captureBaseline");
  for (const [label, recorded, effective] of [
    ["changed", command, "./jest"],
    ["masked", "TEST_TOKEN=[REDACTED] ./jest", "TEST_TOKEN=[REDACTED] ./jest"],
  ] as const) {
    const f = await fixture(label, { recorded, effective });
    await f.resume(concurrency);
    expect(f.rows("baseline-capacity-mismatch").map(e => e.data)).toEqual([expect.objectContaining({
      baselineCapacity: oldCapacity, currentCapacity: { forkCap: deriveForkCap(1), cores: oldCapacity.cores },
      archive: null, remedy: "none: commands changed or masked",
    })]);
    expect(f.rows("baseline-recapture-start")).toEqual([]);
    const testRows = f.rows("gate-result").filter(e => e.data.gate === "test");
    expect(testRows.map(e => e.data)).toContainEqual(expect.objectContaining({
      pass: false, disposition: "behavioral", capacity: oldCapacity,
    }));
    expect(testRows.every(e => e.data.pass === false)).toBe(true);
    expect(readFileSync(f.path, "utf8")).toBe(f.bytes);
    expect(existsSync(f.archive(1))).toBe(false);
  }
  expect(spy).not.toHaveBeenCalled();
}, 60_000);

test("a legacy unstamped entry journals no mismatch while a stamped entry at another cap in the same test journals one", async () => {
  for (const stamped of [false, true]) {
    const f = await fixture(`legacy-${stamped}`, { stamped });
    const summary = await f.resume();
    expect(summary.done, JSON.stringify(f.rows("gate-result").map(e => e.data.details))).toEqual(["T1"]);
    expect(f.rows("baseline-capacity-mismatch")).toHaveLength(stamped ? 1 : 0);
    expect(readFileSync(f.path, "utf8") === f.bytes).toBe(!stamped);
  }
}, 60_000);

test("after the recapture a baseline red test is forgiven and a covering leg is admitted again", async () => {
  const f = await fixture("covering", { repair: true });
  vi.spyOn(baselines, "captureBaseline").mockImplementation(async (...args) => {
    const captured = await capture(...args);
    // Supply module timings at the capture boundary. The selection and red verdict are real commands.
    Object.assign(captured.commands.test!, {
      fileDurations: [
        { file: "tests/a.test.ts", durationMs: 4, failed: true },
        { file: "tests/b.test.ts", durationMs: 1, failed: false },
        { file: "tests/other.test.ts", durationMs: 95, failed: false },
      ],
      fileOutcomes: true,
    });
    return captured;
  });
  const summary = await f.resume();
  expect(summary.done, JSON.stringify(f.rows("gate-result").map(e => e.data.details))).toEqual(["T1"]);
  const testRows = f.rows("gate-result").filter(e => e.data.gate === "test").map(e => e.data);
  expect(testRows).toContainEqual(expect.objectContaining({
    pass: true, selectedTests: ["tests/a.test.ts", "tests/b.test.ts"],
    selectionDecision: expect.objectContaining({
      covering: expect.objectContaining({ reason: "diagnostic-admitted" }),
    }),
  }));
  expect(testRows).toContainEqual(expect.objectContaining({
    pass: true, fullSuite: true, baselineProvenance: expect.objectContaining({ baseRef: f.baseRef }),
  }));
  expect(f.rows("run-end")[0]?.data.forgiven).toEqual(expect.arrayContaining([expect.objectContaining({ gate: "test" })]));
}, 60_000);
