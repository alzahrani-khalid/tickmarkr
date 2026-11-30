import { execSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import * as baselineModule from "../../src/gates/baseline.js";
import { type Baseline, resetCalmWindowForTests, setCalmWindowForTests } from "../../src/gates/baseline.js";
import { computeVerificationIdentity, getVerdictStore } from "../../src/gates/cache.js";
import { type GateContext, resetLoadProviderForTests, runGates, setLoadProviderForTests, storeRefusal } from "../../src/gates/run-gates.js";
import * as manifest from "../../src/gates/test-manifest.js";
import type { GateResult } from "../../src/gates/types.js";
import { validateGraph } from "../../src/graph/schema.js";
import { gitHead, resolvedCapacity, shell } from "../../src/run/git.js";
import { COMMAND_LEASE_TOKEN_ENV, runWithCommandLease } from "../../src/run/lease.js";
import { makeRepo, makeTestTempDir, T } from "../helpers/tmprepo.js";

// Row 587 (a), the closed STORE table: an executed test red is refused the verdict store by the executed invocation's
// OWN load samples (mean >= 2 x cores, peak >= 4 x cores) or by a structured hang or signal kill, at both store writes
// (the battery's and the merge-candidate full job's). Zero tokens: a scripted runner, a fake judge.

const CORES = availableParallelism();
const FAILURE = "FAIL tests/a.test.ts > adds\nAssertionError: expected 1 to be 2";
// A selected invocation passes. A full invocation can request three acknowledged samples
// before exiting, so the peak-only cell has at least two calm samples beside its single peak.
const SCRIPT = `if [ $# -gt 0 ]; then echo selected >> calls.txt; exit 0; fi
echo full >> calls.txt
if [ -f green.txt ]; then exit 0; fi
if [ -f sample.txt ]; then
  for step in 1 2 3; do
    touch "request-$step"
    until [ -f "ack-$step" ]; do sleep 0.02; done
  done
fi
cat out.txt
if [ -f kill.txt ]; then kill -TERM $$; fi
exit 1
`;
const COMMAND = "bash run.sh";

beforeEach(() => setCalmWindowForTests({ loadProvider: () => 0 }));
afterEach(() => { resetCalmWindowForTests(); resetLoadProviderForTests(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function judged(): Pick<GateContext, "cfg" | "adapters"> {
  const scriptPath = join(makeTestTempDir("tickmarkr-load-store-judge-"), "s.json");
  writeFileSync(scriptPath, JSON.stringify({ tasks: {} }));
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.judge.adapter = "fake";
  return { cfg, adapters: [new FakeAdapter(scriptPath)] };
}

/** select: the round screens tests/a.test.ts (green), the command oracle passes, and the merge-candidate full job is the red. */
async function fixture(opts: { select?: boolean; out?: string; command?: string } = {}) {
  const command = opts.command ?? COMMAND;
  const repo = makeRepo({ "tests/a.test.ts": "// initial\n", "run.sh": SCRIPT,
    "package.json": JSON.stringify({ scripts: { test: COMMAND } }),
    ".gitignore": "calls.txt\nout.txt\nsample.txt\nrequest-*\nack-*\nkill.txt\ngreen.txt\n.tickmarkr/\n" });
  const baseline: Baseline = { commands: { test: { exitCode: 0, fingerprints: [], ceilingMs: 30_000 } } };
  writeFileSync(join(repo, "out.txt"), `${opts.out ?? FAILURE}\n`);
  const baseRef = await gitHead(repo);
  writeFileSync(join(repo, "tests/a.test.ts"), "// changed\n");
  execSync('git add -A && git commit --no-gpg-sign -q -m "change test"', { cwd: repo });
  const select = opts.select === true;
  const task = validateGraph({ version: 1, spec: { source: "native", paths: ["s"], hash: "h" }, tasks: [T("T1", {
    gates: select ? ["build", "test", "lint", "evidence", "scope", "acceptance"] : ["build", "test", "lint", "evidence", "scope"],
    files: ["tests/**"], acceptance: [{ oracle: "command", command: "true" }],
  })] }).tasks[0]!;
  const ctx: GateContext = {
    worktree: repo, baseRef, commands: { test: command }, baseline,
    author: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" },
    result: { ok: true, summary: "", deviations: [], raw: "" },
    channels: [], ...(select ? judged() : { adapters: [], cfg: structuredClone(DEFAULT_CONFIG) }),
    ...(select ? { selectTests: true, requiredRepairTests: ["tests/a.test.ts"], selectionReason: "known-failing-files" } : {}),
    stateDir: makeTestTempDir("tickmarkr-load-store-"),
  };
  const store = getVerdictStore(ctx.stateDir!);
  const identity = (await computeVerificationIdentity({ worktree: repo, gate: "test", command, baseline, capacity: resolvedCapacity() }))!;
  const fulls = () => existsSync(join(repo, "calls.txt")) ? readFileSync(join(repo, "calls.txt"), "utf8").split("\n").filter((l) => l === "full").length : 0;
  const testRow = async (over: Partial<GateContext> = {}) => (await runGates(task, { ...ctx, ...over })).results.find((r) => r.gate === "test")!;
  return { repo, store, identity, fulls, testRow };
}

const LEASED = "npm test";
async function withLeaseSamples<T>(loads: { wait?: number; run: number }[], round: () => Promise<T>) {
  vi.stubEnv(COMMAND_LEASE_TOKEN_ENV, undefined);
  let load = 0;
  let sampled: (() => void) | undefined;
  setLoadProviderForTests(() => { sampled?.(); return load; });
  let attempt = 0;
  const row = await runWithCommandLease(async (cmd, run) => {
    if (cmd !== LEASED) return run(); // selected screens do not consume a full attempt
    const next = loads[attempt++]!;
    if (next.wait !== undefined) {
      load = next.wait;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("command lease wait was never sampled")), 15_000);
        sampled = () => { clearTimeout(timer); resolve(); };
      });
      sampled = undefined;
    }
    load = next.run;
    try { return await run(); } finally { load = 0; }
  }, round);
  expect(attempt).toBe(loads.length);
  return row;
}

describe("row 587 (a) — the closed store table over the invocation's own load samples", { timeout: 60_000 }, () => {
  test("a full test red whose own samples reach the mean load bound is not stored at either store write and the next round at that tree executes", async () => {
    for (const select of [false, true]) {
      const { store, identity, fulls, testRow } = await fixture({ select, command: LEASED });
      const round = () => withLeaseSamples([{ wait: 0, run: 2 * CORES }], testRow);
      const first = await round();
      expect(first).toMatchObject({ pass: false, meta: { notReusable: "mean-load" } });
      expect(first.meta?.load1Mean as number).toBeLessThan(2 * CORES);
      if (select) expect(first.meta?.fullSuite).toBe(true);
      expect(store.get(identity)).toBeUndefined();
      const second = await round();
      expect(second.meta?.reused).toBeUndefined();
      expect(second.meta?.notReusable).toBe("mean-load");
      expect(fulls()).toBe(2);
    }
  });

  test("a full test red whose own samples reach the peak load bound alone is not stored", async () => {
    for (const select of [false, true]) {
      const { repo, store, identity, fulls, testRow } = await fixture({ select });
      writeFileSync(join(repo, "sample.txt"), "");
      let peaks = 0;
      setLoadProviderForTests(() => {
        for (const step of [1, 2, 3]) {
          const ack = join(repo, `ack-${step}`);
          if (existsSync(join(repo, `request-${step}`)) && !existsSync(ack)) {
            writeFileSync(ack, "");
            if (step === 2) { peaks++; return 4 * CORES; }
          }
        }
        return 0;
      });
      const first = await testRow();
      if (select) expect(first.meta?.fullSuite).toBe(true);
      expect(peaks).toBe(1);
      expect(first.meta?.notReusable).toBe("peak-load");
      expect(store.get(identity)).toBeUndefined();
      for (const step of [1, 2, 3]) {
        rmSync(join(repo, `request-${step}`));
        rmSync(join(repo, `ack-${step}`));
      }
      expect((await testRow()).meta?.notReusable).toBe("peak-load");
      expect(peaks).toBe(2);
      expect(fulls()).toBe(2);
    }
  });

  test("a test red ended by the gate's structured hang kill or a structured signal kill is not stored", async () => {
    setLoadProviderForTests(() => 0);
    const original = baselineModule.compareToBaseline;
    const hang = { gate: "test", pass: false, details: 'infra hang: "tests/a.test.ts" started and did not complete within its 10ms budget',
      meta: { classification: "infra", infra: true, kind: "hang", file: "tests/a.test.ts", hangBudgetMs: 10 } } as GateResult;
    for (const [red, cell] of [[undefined, "signal-kill"], [hang, "hang-kill"]] as const) {
      const { repo, store, identity, testRow } = await fixture();
      if (!red) { // the runner itself dies of SIGTERM before naming any failure
        writeFileSync(join(repo, "kill.txt"), "");
        writeFileSync(join(repo, "out.txt"), "booting\n");
      }
      const spy = vi.spyOn(baselineModule, "compareToBaseline").mockImplementation((...args) =>
        red && args[3].includes("test") ? Promise.resolve([structuredClone(red)]) : original(...args));
      const testCalls = () => spy.mock.calls.filter((call) => (call[3] as readonly string[]).includes("test")).length;
      const first = await testRow();
      expect(testCalls()).toBe(1);
      expect(first.meta?.notReusable).toBe(cell);
      // an infrastructure kill keeps its classification beside the stamp
      expect(first.meta).toMatchObject({ classification: "infra", infra: true, kind: cell === "hang-kill" ? "hang" : "signal-exit" });
      if (cell === "signal-kill") expect(first.evidenceReceipt?.termination.kind).toBe("signal");
      expect(store.get(identity)).toBeUndefined();
      await testRow();
      expect(testCalls()).toBe(2);
      vi.restoreAllMocks();
    }
    for (const select of [false, true]) {
      const { repo, store, identity, fulls, testRow } = await fixture({ select });
      writeFileSync(join(repo, "kill.txt"), "");
      const first = await testRow();
      if (select) expect(first.meta?.fullSuite).toBe(true);
      expect(first).toMatchObject({ pass: false, evidenceReceipt: { termination: { kind: "signal", signal: "SIGTERM" } },
        meta: { classification: "regression", notReusable: "signal-kill" } });
      expect(store.get(identity)).toBeUndefined();
      expect((await testRow()).meta?.reused).toBeUndefined();
      expect(fulls()).toBe(2);
    }
    // control: the same runner red with its own exit termination is stored
    const { store, identity, testRow } = await fixture();
    const first = await testRow();
    expect(first.evidenceReceipt?.termination.kind).toBe("exit");
    expect(first.meta?.notReusable).toBeUndefined();
    expect(store.get(identity)).toMatchObject({ pass: false });
  });

  test("a test red below both bounds or with missing or non-finite load samples is stored and reused at the identical tree", async () => {
    for (const load of [2 * CORES - 0.5, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      setLoadProviderForTests(() => load as number);
      const { store, identity, fulls, testRow } = await fixture();
      const first = await testRow();
      expect(first.pass).toBe(false);
      expect(first.meta?.notReusable).toBeUndefined();
      expect(store.get(identity)).toMatchObject({ pass: false });
      const second = await testRow();
      expect(second).toMatchObject({ pass: false, meta: { reused: true } });
      expect(fulls()).toBe(1);
    }
  });

  test("a kill signal name quoted in the output of an ordinary red never refuses the store and leaves no not reusable stamp", async () => {
    setLoadProviderForTests(() => 0);
    const { store, identity, fulls, testRow } = await fixture({
      out: "FAIL tests/a.test.ts > forwards SIGKILL\nAssertionError: expected 'SIGKILL' to be 'SIGTERM'\nworker exited with SIGTERM",
    });
    const first = await testRow();
    expect(first.pass).toBe(false);
    expect(first.meta?.infra).not.toBe(true);
    expect(first.meta?.notReusable).toBeUndefined();
    expect(store.get(identity)).toMatchObject({ pass: false });
    expect((await testRow()).meta?.reused).toBe(true);
    expect(fulls()).toBe(1);
  });
});

const TIMEOUT = "Error: [vitest-worker]: Timeout calling worker";
const receipt = (kind: "exit" | "signal") => ({ termination: { kind, exitCode: kind === "exit" ? 1 : null, signal: kind === "signal" ? "SIGTERM" : null, timedOut: false } });

describe("row 587 (a) — the refusing invocation is the one that produced the red, and it leaves nothing older behind", { timeout: 120_000 }, () => {
  test("a refused red at either write leaves no older green or red reusable at that tree, so the next round executes", async () => {
    for (const select of [false, true]) for (const prior of ["green", "red"] as const) {
      const { repo, store, identity, fulls, testRow } = await fixture({ select });
      setLoadProviderForTests(() => 0);
      if (prior === "green") writeFileSync(join(repo, "green.txt"), "");
      expect((await testRow()).pass).toBe(prior === "green");
      rmSync(join(repo, "green.txt"), { force: true });
      expect(store.get(identity)).toMatchObject({ pass: prior === "green" });
      setLoadProviderForTests(() => 2 * CORES);
      const forced = await testRow({ singleExecution: true }); // executes over the older entry
      expect(forced.meta?.notReusable).toBe("mean-load");
      expect(store.get(identity)).toBeUndefined();
      setLoadProviderForTests(() => 0);
      const before = fulls();
      const next = await testRow();
      expect(next.meta?.reused).toBeUndefined();
      expect(next.pass).toBe(false);
      expect(fulls()).toBe(before + 1);
    }
  });

  test("a peak sampled only while the command waits for its lease leaves the calm red reusable at both writes", async () => {
    for (const select of [false, true]) {
      const { store, identity, fulls, testRow } = await fixture({ select, command: LEASED });
      const row = await withLeaseSamples([{ wait: 4 * CORES, run: 0 }], testRow);
      if (select) expect(row.meta?.fullSuite).toBe(true);
      expect(row.meta?.load1Max).toBe(4 * CORES);
      expect(row.meta?.notReusable).toBeUndefined();
      expect(store.get(identity)).toMatchObject({ pass: false });
      expect((await testRow()).meta?.reused).toBe(true);
      expect(fulls()).toBe(1);
    }
  });

  test("both writes decide from the retry that produced the red, never from the attempt before it", async () => {
    for (const select of [false, true]) for (const [firstLoad, retryLoad, cell] of [[0, 2 * CORES, "mean-load"], [4 * CORES, 0, undefined]] as const) {
      const { repo, store, identity, fulls, testRow } = await fixture({ select, command: LEASED, out: TIMEOUT });
      setCalmWindowForTests({ loadProvider: () => { writeFileSync(join(repo, "out.txt"), `${FAILURE}\n`); return 0; } });
      const row = await withLeaseSamples([{ run: firstLoad }, { wait: 4 * CORES, run: retryLoad }], testRow);
      if (select) expect(row.meta?.fullSuite).toBe(true);
      expect(fulls()).toBe(2);
      expect(row.evidenceReceipts?.map(r => r.termination.kind)).toEqual(["exit", "exit"]);
      expect(row.pass).toBe(false);
      expect(row.meta?.notReusable).toBe(cell);
      if (cell) expect(store.get(identity)).toBeUndefined();
      else expect(store.get(identity)).toMatchObject({ pass: false });
    }
  });

  test("a signal that ended an earlier, retried attempt never stamps the red its exit-1 retry produced", async () => {
    for (const select of [false, true]) {
      const { repo, testRow } = await fixture({ select, out: TIMEOUT });
      writeFileSync(join(repo, "kill.txt"), "");
      setLoadProviderForTests(() => 0);
      setCalmWindowForTests({ loadProvider: () => {
        rmSync(join(repo, "kill.txt"), { force: true });
        writeFileSync(join(repo, "out.txt"), "worker exited with SIGTERM\n");
        return 0;
      } });
      const row = await testRow();
      expect(row.evidenceReceipts?.map((r) => r.termination.kind)).toEqual(expect.arrayContaining(["signal", "exit"]));
      expect(row.evidenceReceipts?.at(-1)?.termination.kind).toBe("exit");
      expect(row.meta?.notReusable).not.toBe("signal-kill");
    }
  });

  test("a manifested red counts its first pass and continuation and excludes both discovery commands", async () => {
    const phases = ["discovery", "first-pass", "continuation-discovery", "continuation"] as const;
    const evaluate = vi.spyOn(manifest, "evaluateManifestedTest");
    for (const hot of phases) {
      const { repo, store, identity, testRow } = await fixture({ command: "vitest run" });
      let load = 0;
      setLoadProviderForTests(() => load);
      // Supply the manifest evaluator's phase report with the PIDs of four real children.
      evaluate.mockImplementationOnce(async () => {
        const observed = [];
        for (const phase of phases) {
          load = phase === hot ? 4 * CORES : 0;
          let pid: number | undefined;
          await shell("true", repo, 15_000, false, { onSpawn: child => { pid = child; } });
          expect(pid).toBeDefined();
          observed.push({ phase, pid });
        }
        load = 0;
        return { pass: false, kind: "work", classification: "regression", details: FAILURE,
          exitCode: 1, reportPath: "report.json", phaseCapacities: [
            { phase: "first-pass", nonce: "first", capacity: resolvedCapacity() },
            { phase: "continuation", nonce: "retry", capacity: resolvedCapacity() },
          ], meta: { classification: "regression", nonce: "retry", recovery: { firstNonce: "first", retryNonce: "retry" },
            verificationJob: { phases: observed } } };
      });
      const row = await testRow();
      if (hot === "first-pass" || hot === "continuation") {
        expect(["mean-load", "peak-load"]).toContain(row.meta?.notReusable);
        expect(store.get(identity)).toBeUndefined();
      } else {
        expect(row.meta?.notReusable).toBeUndefined();
        expect(store.get(identity)).toMatchObject({ pass: false });
      }
    }
  });

  test("the store table reads the ending attempt's receipt for a killed payload or continuation", () => {
    const red = (meta: Record<string, unknown>, receipts: ("exit" | "signal")[]) =>
      ({ gate: "test", pass: false, details: "x", meta, evidenceReceipt: receipt(receipts.at(-1)!), evidenceReceipts: receipts.map(receipt) }) as unknown as GateResult;
    const infra = { classification: "infra", infra: true };
    expect(storeRefusal(red({ ...infra, missingCertificate: true }, ["exit", "signal"]), undefined)).toBe("signal-kill");
    expect(storeRefusal(red({ ...infra, kind: "signal-exit" }, ["signal", "exit"]), undefined)).toBeUndefined();
    expect(storeRefusal(red({ classification: "regression", continuation: { kind: "hang", ...infra } }, ["exit", "exit"]), undefined)).toBe("hang-kill");
    expect(storeRefusal(red({ classification: "regression", continuation: { kind: "infra", ...infra, missingCertificate: true } }, ["exit", "signal"]), undefined)).toBe("signal-kill");
    expect(storeRefusal(red({ classification: "regression" }, ["exit", "signal"]), undefined)).toBe("signal-kill");
    const receiptless = { ...red(infra, ["signal"]), evidenceReceipt: undefined };
    expect(storeRefusal(receiptless, undefined)).toBeUndefined();
    expect(storeRefusal(red({ classification: "regression" }, ["exit"]), [0, 0])).toBeUndefined();
  });
});
