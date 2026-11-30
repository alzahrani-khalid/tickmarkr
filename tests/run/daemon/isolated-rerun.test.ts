// Rows 486, 508 (b): a non-infra test red that lies wholly outside files[], that names only wall-clock bounds, or that
// was recorded at a mean load of at least twice the cores is re-run alone (adjudicateInfraShapedRed) before anything
// is charged. Zero tokens: fake adapter, subprocess driver, a scripted gate command (meta injected after the gate) or a
// physical stand-in vitest runner that writes the production report for exactly the files it is handed.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { afterEach, describe, expect, test, vi } from "vitest";
import { approve } from "../../../src/cli/commands/approve.js";
import * as baselineModule from "../../../src/gates/baseline.js";
import { resetCalmWindowForTests, setCalmWindowForTests } from "../../../src/gates/baseline.js";
import { VerdictStore } from "../../../src/gates/cache.js";
import * as gateRunner from "../../../src/gates/run-gates.js";
import { runDaemon } from "../../../src/run/daemon.js";
import { Journal, receiptOrigin, repairsSinceApproval, type JournalEvent } from "../../../src/run/journal.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../../helpers/tmprepo.js";

const SLOW = "tests/slow.test.ts";
const CLEAN = "\nclassification: regression; runner-level diagnostic: never-started 0; reporter errors 0; runner vitest";
const of = (evs: JournalEvent[], event: string) => evs.filter((e) => e.event === event && e.taskId === "T1");
const testRows = (evs: JournalEvent[]) => of(evs, "gate-result").filter((e) => e.data.gate === "test");

afterEach(() => { vi.restoreAllMocks(); gateRunner.resetLoadProviderForTests(); resetCalmWindowForTests(); });

/** The full run fails with `message` under a FAIL headline naming `headline` (none when null); a narrowed invocation
 * (a file argument) is the isolated rerun, logged. */
function repoWith(opts: { files: string[]; message: string; failingTests?: string[]; failingFiles?: string[]; headline?: string | null; rerun: string }) {
  const dir = makeTestTempDir("tickmarkr-isolated-rerun-");
  const reruns = join(dir, "reruns.log");
  const script = join(dir, "gate.sh");
  const headline = opts.headline === undefined ? SLOW : opts.headline;
  writeFileSync(script, [
    "[ -f t1.txt ] || exit 0",
    `if [ $# -gt 0 ]; then echo "rerun $*" >> ${JSON.stringify(reruns)}; ${opts.rerun}; fi`,
    `${headline === null ? "" : `echo 'FAIL ${headline} > slow'; `}echo '${opts.message}'; exit 1`,
  ].join("\n") + "\n");
  const original = gateRunner.runGates;
  const rounds: gateRunner.GateContext[] = [];
  vi.spyOn(gateRunner, "runGates").mockImplementation((task, ctx, ...rest) => (rounds.push(ctx), original)(task, {
    ...ctx,
    onGate: async (event) => {
      if (event.phase === "end" && event.result.gate === "test" && !event.result.pass && event.result.meta?.infra !== true) {
        // the manifest path's complete attribution and certificate, which a scripted runner cannot print itself
        if (!event.result.meta?.reused) {
          event.result.meta = { ...event.result.meta, classification: "regression", failingFiles: opts.failingFiles ?? [SLOW], fullSuite: true,
            failingTests: opts.failingTests ?? [`FAIL ${headline ?? SLOW} > slow: ${opts.message}`] };
        }
        if (!String(event.result.details).includes("runner-level diagnostic")) event.result.details += CLEAN;
      }
      await ctx.onGate?.(event);
    },
  }, ...rest));
  const made = setupRepo(
    [T("T1", { files: opts.files, gates: ["build", "test", "lint", "evidence", "scope"] })],
    { consult: { action: "human", notes: "operator decides" },
      tasks: { T1: [{ shell: `echo one > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "t1" } },
        ...Array.from({ length: 5 }, () => ({ shell: "true", result: { ok: true, summary: "same tree" } }))] } },
    stringify({ gates: { build: "true", test: `sh ${script}`, lint: "true" } }),
  );
  mkdirSync(join(made.repo, "tests"), { recursive: true });
  writeFileSync(join(made.repo, SLOW), "// the attributed failing file\n");
  execFileSync("git", ["add", SLOW], { cwd: made.repo });
  execFileSync("git", ["commit", "--no-gpg-sign", "-q", "-m", "slow test"], { cwd: made.repo });
  return { ...made, reruns, rounds };
}

/** Row 587 (a): a red measured at high load is no longer stored, so a later round at its tree executes it again.
 * The cases that settle a REUSED high-load red seed the store as a pre-587 engine wrote it during `run`: the
 * first executed test red, unstamped, under the identity its round looked up, with that round's origin. */
async function withLegacyStoredRed(run: () => Promise<unknown>, rounds: gateRunner.GateContext[], repo: string, runId: string) {
  const from = rounds.length;
  const get = vi.spyOn(VerdictStore.prototype, "get");
  const compare = vi.spyOn(baselineModule, "compareToBaseline");
  await run();
  const at = get.mock.calls.findIndex(([id]) => id?.gate === "test");
  const settled = compare.mock.settledResults.flatMap((s) => s.type === "fulfilled" ? s.value : []);
  const red = settled.find((r) => r.gate === "test" && !r.pass)!;
  const [store, id] = [get.mock.contexts[at], get.mock.calls[at]?.[0]];
  get.mockRestore();
  compare.mockRestore();
  expect(red).toBeDefined();
  expect(store!.set(id, { ...red, meta: { ...red.meta, source: "gate", runDir: Journal.open(repo, runId).dir,
    ...(rounds[from]?.provenance ? { origin: rounds[from]!.provenance } : {}) } })).toBe(true);
}
const reran = (log: string) => { try { return readFileSync(log, "utf8").split("\n").filter(Boolean); } catch { return []; } };

/** A physical stand-in runner resolved as vitest (tests/gates/shaped-remeasure.test.ts's shape): `list` names the
 * files its filters select, and every payload over t1.txt writes the nonce-bound production report in which SLOW
 * fails — for exactly the files it was handed — and logs its file arguments. */
function vitestRunner() {
  const dir = makeTestTempDir("tickmarkr-isolated-runner-");
  const log = join(dir, "calls.log");
  const bin = join(dir, "vitest");
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), args = process.argv.slice(2), slow = ${JSON.stringify(SLOW)};
const filters = args.filter(a => !a.startsWith('-') && a.endsWith('.test.ts'));
const files = [slow].filter(f => !filters.length || filters.some(q => q === f || q.endsWith('/' + f)));
if (args[0] === 'list') { console.log(JSON.stringify(files.map(f => ({ file: path.resolve(f) })))); process.exit(0); }
const work = fs.existsSync('t1.txt'), nonce = process.env.TICKMARKR_TEST_NONCE, now = Date.now();
if (work) fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(filters) + '\\n');
const done = (status) => ({ at: now, status, tests: { passed: status === 'passed' ? 1 : 0, failed: status === 'failed' ? 1 : 0, skipped: 0 },
  ...(status === 'failed' ? { failures: ['FAIL ' + slow + ' > slow: expected 1 to be 2'], evidence: [{ test: slow + ' > slow', text: '', unavailable: true }] } : {}) });
const report = { nonce, requested: files, started: Object.fromEntries(files.map(f => [f, now])),
  completed: Object.fromEntries(files.map(f => [f, done(work ? 'failed' : 'passed')])),
  certificate: { at: now, exitCode: work ? 1 : 0, errors: 0, diagnostics: [] } };
fs.writeFileSync(process.env.TICKMARKR_TEST_REPORT, JSON.stringify(report));
process.exit(work ? 1 : 0);
`, { mode: 0o755 });
  return { command: `'${bin}' run`, calls: () => reran(log).map((line) => JSON.parse(line) as string[]) };
}

/** The rerun passed alone: one isolated rerun of SLOW, journalled with its trigger and titles, then an uncharged
 * infra park under the unresolved original red — before any worker turn. */
function expectParkedBeforeAnyTurn(all: JournalEvent[], reruns: string, trigger: string, titles: string[]) {
  expect(reran(reruns)).toEqual([`rerun ${SLOW}`]);
  expect(of(all, "gate-reobserved").map((e) => e.data)).toMatchObject([{ outcome: "passed", files: [SLOW], trigger, titles }]);
  const park = of(all, "task-human").at(-1)!;
  expect(park.data.kind).toBe("infra");
  expect(park.data.reason).toContain(`not reproduced by one isolated rerun of ${SLOW} (passed)`);
  expect(park.data.reason).toContain("the original red stands unresolved");
  expect(park.data.reason).toContain(`trigger ${trigger}`);
  for (const title of titles) expect(park.data.reason).toContain(title);
  expect(testRows(all).map((e) => e.data.pass)).toEqual([false]);
  expectUncharged(all);
}
function expectUncharged(all: JournalEvent[]) {
  expect(of(all, "repair-attempt")).toEqual([]);
  expect(of(all, "task-dispatch")).toHaveLength(1);
  expect(of(all, "merge")).toEqual([]);
  expect(repairsSinceApproval(all, "T1")).toBe(0);
}

describe("rows 486, 508 (b) — the isolated rerun before any charge (production daemon, zero tokens)", { timeout: 300_000 }, () => {
  test("a full suite red whose every failing file lies outside the task files and passes alone parks as infrastructure and charges no worker", async () => {
    gateRunner.setLoadProviderForTests(() => 0);
    const { repo, fake, reruns } = repoWith({ files: ["t1.txt"], message: "AssertionError: expected 1 to be 2", rerun: "exit 0" });
    const summary = await runDaemon(repo, { adapters: [fake], runId: "run-isolated-outside-pass" });
    expect(summary.human).toEqual(["T1"]);
    const all = Journal.open(repo, "run-isolated-outside-pass").read();
    expectParkedBeforeAnyTurn(all, reruns, "outside-scope", [`FAIL ${SLOW} > slow: AssertionError: expected 1 to be 2`]);
    expect(of(all, "gate-fresh-forced")).toEqual([]);
  });

  test("a red of wall clock bounds only with no runner diagnostic is rerun alone before any worker turn", async () => {
    gateRunner.setLoadProviderForTests(() => 0);
    const message = "expected 1180 to be less than 1000";
    const titles = [`FAIL ${SLOW} > slow: ${message}`, `FAIL ${SLOW} > slow twice: Test timed out in 5000ms.`];
    const { repo, fake, reruns } = repoWith({ files: ["t1.txt", "tests/**"], message, failingTests: titles, rerun: "exit 0" });
    const summary = await runDaemon(repo, { adapters: [fake], runId: "run-isolated-timing" });
    expect(summary.human).toEqual(["T1"]);
    const all = Journal.open(repo, "run-isolated-timing").read();
    // no runner diagnostic: the base condition (timeout shape AND a runner infra diagnostic) does not hold
    expect(String(testRows(all)[0]!.data.details)).not.toMatch(/never-started [1-9]|vitest-worker/);
    // the reporter's list rides the journaled row, so a journal-only restore can still read the trigger and titles
    expect(testRows(all)[0]!.data.failingTests).toEqual(titles);
    expectParkedBeforeAnyTurn(all, reruns, "timing-only", titles);
  });

  test("a red recorded at a mean load above twice the cores is rerun alone before any worker turn", async () => {
    const load = 2 * availableParallelism() + 1;
    gateRunner.setLoadProviderForTests(() => load);
    const message = "AssertionError: expected 1 to be 2";
    const { repo, fake, reruns } = repoWith({ files: ["t1.txt", "tests/**"], message, rerun: "exit 0" });
    const summary = await runDaemon(repo, { adapters: [fake], runId: "run-isolated-load" });
    expect(summary.human).toEqual(["T1"]);
    const all = Journal.open(repo, "run-isolated-load").read();
    expect(testRows(all)[0]!.data.load1Mean).toBe(load);
    expectParkedBeforeAnyTurn(all, reruns, "host-load", [`FAIL ${SLOW} > slow: ${message}`]);
  });

  test("an outside scope red that is red again alone is charged as before after its rerun is journalled", async () => {
    gateRunner.setLoadProviderForTests(() => 0);
    setCalmWindowForTests({ loadProvider: () => 0 });
    const runner = vitestRunner();
    const { repo, fake } = setupRepo([T("T1", { files: ["t1.txt"], gates: ["build", "test", "lint", "evidence", "scope"] })], {
      consult: { action: "human", notes: "operator decides" },
      tasks: { T1: [{ shell: `echo one > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "t1" } },
        ...Array.from({ length: 5 }, () => ({ shell: "true", result: { ok: true, summary: "same tree" } }))] },
    }, stringify({ gates: { build: "true", test: runner.command, lint: "true" } }));
    mkdirSync(join(repo, "tests"), { recursive: true });
    writeFileSync(join(repo, SLOW), "// the attributed failing file\n");
    execFileSync("git", ["add", SLOW], { cwd: repo });
    execFileSync("git", ["commit", "--no-gpg-sign", "-q", "-m", "slow test"], { cwd: repo });
    const reobserve = vi.spyOn(gateRunner, "reobserveTestFiles");
    const summary = await runDaemon(repo, { adapters: [fake], runId: "run-isolated-outside-reproduced" });
    expect(summary.human).toEqual(["T1"]);
    const all = Journal.open(repo, "run-isolated-outside-reproduced").read();
    // the isolated rerun executed: the runner was handed exactly SLOW, after the unfiltered full suite
    expect(reobserve.mock.calls.map((call) => call[3])).toEqual([[SLOW], [SLOW]]);
    const calls = runner.calls();
    expect(calls[0]).toEqual([]);
    expect(calls.filter((files) => files.length === 1 && files[0] === SLOW).length).toBeGreaterThanOrEqual(2);
    const firstReobserved = all.findIndex((e) => e.event === "gate-reobserved");
    const firstCharge = all.findIndex((e) => e.event === "repair-attempt");
    expect(all[firstReobserved]!.data).toMatchObject({ outcome: "reproduced", trigger: "outside-scope", files: [SLOW], selection: [SLOW], pass: false });
    // the rerun is journalled first, then today's outside-scope path: the charge, the forced fresh re-execution
    // of the unchanged subject, and its gate-fail park out of scope
    expect(firstCharge).toBeGreaterThan(firstReobserved);
    expect(testRows(all)[0]!.data.pass).toBe(false);
    expect(of(all, "repair-attempt").map((e) => e.data)).toMatchObject([{ charge: 1, gates: ["test"] }]);
    expect(of(all, "gate-fresh-forced").map((e) => e.data.reason)).toEqual(["no-commit-out-of-scope-red"]);
    expect(of(all, "gate-reobserved").map((e) => e.data.outcome)).toEqual(["reproduced", "reproduced"]);
    const park = of(all, "task-human").at(-1)!;
    expect(park.data.kind).toBe("gate-fail");
    expect(park.data.reason).toContain("outside files[]");
    expect(of(all, "merge")).toEqual([]);
  });

  test("a qualifying red with no attributable file in the checkout parks unattributed as infrastructure and charges no worker", async () => {
    const load = 2 * availableParallelism() + 1;
    for (const [runId, headline, failingFiles] of [
      ["run-isolated-no-headline", null, []],
      ["run-isolated-absent-file", "tests/absent.test.ts", ["tests/absent.test.ts"]],
    ] as const) {
      gateRunner.setLoadProviderForTests(() => load);
      const { repo, fake, reruns } = repoWith({ files: ["t1.txt", "tests/**"], message: "AssertionError: expected 1 to be 2",
        headline, failingFiles: [...failingFiles], rerun: "exit 0" });
      const summary = await runDaemon(repo, { adapters: [fake], runId });
      expect(summary.human, runId).toEqual(["T1"]);
      const all = Journal.open(repo, runId).read();
      expect(reran(reruns), runId).toEqual([]);
      expect(of(all, "gate-reobserved").map((e) => e.data), runId).toMatchObject([{ outcome: "unattributed", files: [], trigger: "host-load" }]);
      const park = of(all, "task-human").at(-1)!;
      expect(park.data.kind, runId).toBe("infra");
      expect(park.data.reason, runId).toContain("its attributed files (none attributable) (unattributed)");
      expectUncharged(all);
      vi.restoreAllMocks();
    }
  });

  test("a replay settles each isolated rerun trigger from its own observation across both ledger cuts", async () => {
    for (const trigger of ["host-load", "timing-only", "outside-scope"] as const) {
      const runId = `run-isolated-replay-${trigger}`;
      gateRunner.setLoadProviderForTests(() => trigger === "host-load" ? 2 * availableParallelism() + 1 : 0);
      const files = trigger === "outside-scope" ? ["t1.txt"] : ["t1.txt", "tests/**"];
      const message = trigger === "timing-only" ? "expected 20 to be below 10" : "AssertionError: expected 1 to be 2";
      const { repo, fake, reruns, rounds } = repoWith({ files, message, rerun: "exit 0" });
      const first = () => runDaemon(repo, { adapters: [fake], runId });
      if (trigger === "host-load") await withLegacyStoredRed(first, rounds, repo, runId); else await first();
      const journal = Journal.open(repo, runId);
      const live = journal.read();
      const measured = testRows(live)[0]!;
      const ledger = of(live, "gate-reobserved")[0]!;
      const observation = receiptOrigin(measured.data);
      expect(observation, trigger).toBeDefined();
      expect(ledger.data, trigger).toMatchObject({ outcome: "passed", trigger, observation });

      // The high-load history has just an earlier calm measurement of the same failure. The other
      // histories also have a legacy adjudication whose reproduction belongs to that earlier red.
      const older = { ...measured, data: { ...measured.data, load1Mean: 0, failingTests: [], failingFiles: [],
        evidenceReceipt: undefined, evidenceReceipts: undefined, testExecution: undefined } };
      const earlierLedger = { ...ledger, data: { ...ledger.data, observation: undefined, outcome: "reproduced" } };
      gateRunner.setLoadProviderForTests(() => 0);
      for (const cut of ["before-adjudication", "after-adjudication", "missing-observation"] as const) {
        const label = `${trigger}/${cut}`;
        const prefix = [...live.slice(0, live.indexOf(measured)), older];
        if (trigger !== "host-load") prefix.push(earlierLedger);
        if (cut !== "missing-observation") prefix.push(measured);
        prefix.push(...live.slice(live.indexOf(measured) + 1, live.indexOf(ledger)));
        if (cut === "after-adjudication") prefix.push(ledger);
        writeFileSync(join(journal.dir, "journal.jsonl"), prefix.map((row) => JSON.stringify(row)).join("\n") + "\n");
        const before = reran(reruns).length;
        await runDaemon(repo, { adapters: [fake], runId, resume: true });
        const resumed = journal.read();
        const post = resumed.slice(prefix.length);
        const copy = testRows(post)[0]!;
        expect(copy.data, label).toMatchObject({ pass: false, reused: true, evidenceReceipt: measured.data.evidenceReceipt });
        expect(copy.data.load1Mean, label).toBeUndefined();
        expect(reran(reruns).slice(before), label).toEqual(cut === "before-adjudication" ? [`rerun ${SLOW}`] : []);
        const decisions = of(post, "gate-reobserved").map((e) => e.data);
        if (cut === "after-adjudication") expect(decisions, label).toEqual([]);
        else if (cut === "missing-observation") expect(decisions, label).toMatchObject([{ observation, outcome: "unattributed", files: [] }]);
        else expect(decisions, label).toMatchObject([{ observation, trigger, outcome: "passed", files: [SLOW], titles: measured.data.failingTests }]);
        const parks = of(post, "task-human");
        expect(parks.map((e) => e.data.kind), label).toEqual(["infra"]);
        if (cut !== "missing-observation") expect(parks[0]!.data.reason, label).toContain(`trigger ${trigger}`);
        expect(of(post, "repair-attempt"), label).toEqual([]);
        expect(repairsSinceApproval(resumed, "T1"), label).toBe(0);
        expect(of(post, "task-dispatch"), label).toEqual([]);
        expect(of(post, "merge"), label).toEqual([]);
      }
      vi.restoreAllMocks();
    }
  });

  test("a crash after a calm run's high-load recheck settles the recheck observation before funding a repair", async () => {
    const runId = "run-isolated-recheck-crash";
    const load = 2 * availableParallelism() + 1;
    gateRunner.setLoadProviderForTests(() => 0);
    const { repo, fake, reruns, rounds } = repoWith({ files: ["t1.txt", "tests/**"], message: "AssertionError: expected 1 to be 2", rerun: "exit 0" });
    await runDaemon(repo, { adapters: [fake], runId });
    const journal = Journal.open(repo, runId);
    const calm = testRows(journal.read())[0]!;
    expect(calm.data.load1Mean).toBe(0);
    await approve([runId, "T1", "--recheck", "--on-red", "repair"], repo);
    gateRunner.setLoadProviderForTests(() => load);
    await withLegacyStoredRed(() => runDaemon(repo, { adapters: [fake], runId, resume: true }), rounds, repo, runId);

    const live = journal.read();
    const at = live.findIndex((row) => row.event === "gate-reobserved");
    expect(of(live, "recheck-battery").map((row) => row.data.pass)).toEqual([false]);
    expect(at).toBeGreaterThan(live.indexOf(of(live, "recheck-battery")[0]!));
    const high = testRows(live).at(-1)!;
    expect(high.data).toMatchObject({ commit: calm.data.commit, details: calm.data.details, load1Mean: load });
    expect(receiptOrigin(high.data)).toBeDefined();
    expect(receiptOrigin(high.data)).not.toBe(receiptOrigin(calm.data));
    writeFileSync(join(journal.dir, "journal.jsonl"), live.slice(0, at).map((e) => JSON.stringify(e)).join("\n") + "\n");
    const before = reran(reruns).length;
    gateRunner.setLoadProviderForTests(() => 0);
    await runDaemon(repo, { adapters: [fake], runId, resume: true });
    const post = journal.read().slice(at);
    const copy = testRows(post)[0]!;
    expect(copy.data).toMatchObject({ reused: true, evidenceReceipt: high.data.evidenceReceipt });
    expect(copy.data.load1Mean).toBeUndefined();
    expect(reran(reruns).slice(before)).toEqual([`rerun ${SLOW}`]);
    expect(of(post, "gate-reobserved").map((e) => e.data)).toMatchObject([{ observation: receiptOrigin(high.data),
      trigger: "host-load", outcome: "passed", titles: high.data.failingTests, files: [SLOW] }]);
    expect(of(post, "task-human").map((e) => e.data.kind)).toEqual(["infra"]);
    expect(of(post, "repair-attempt")).toEqual([]);
    expect(of(post, "task-dispatch")).toEqual([]);
  });

  test("a receiptless cache hit takes the newest observation of its producer's run, task, subject and attempt", async () => {
    const runId = "run-isolated-receiptless";
    const load = 2 * availableParallelism() + 1;
    gateRunner.setLoadProviderForTests(() => load);
    const { repo, fake, reruns, rounds } = repoWith({ files: ["t1.txt", "tests/**"], message: "AssertionError: expected 1 to be 2", rerun: "exit 0" });
    await withLegacyStoredRed(() => runDaemon(repo, { adapters: [fake], runId }), rounds, repo, runId);
    const journal = Journal.open(repo, runId);
    const live = journal.read();
    const red = testRows(live)[0]!;
    const prefix = live.slice(0, live.indexOf(red) + 1);
    const origin = { runId: "run-isolated-producer", taskId: "T2", subject: "b".repeat(40), attempt: 2 };
    const producer = Journal.create(repo, origin.runId);
    const calm = { ...red.data, commit: origin.subject, attempt: origin.attempt, load1Mean: 0,
      evidenceReceipt: undefined, evidenceReceipts: undefined, testExecution: undefined };
    const titles = [`FAIL ${SLOW} > slow on producer: expected 1 to be 2`];
    producer.append("gate-result", origin.taskId, calm);
    producer.append("gate-result", origin.taskId, { ...calm, load1Mean: load, failingTests: titles });
    producer.append("gate-result", origin.taskId, { ...calm, attempt: 3 });
    producer.append("gate-result", origin.taskId, { ...calm, commit: red.data.commit });
    producer.append("gate-result", "T1", calm);

    const get = VerdictStore.prototype.get;
    vi.spyOn(VerdictStore.prototype, "get").mockImplementation(function (this: VerdictStore, id) {
      const hit = get.call(this, id);
      return hit?.gate === "test" && !hit.pass ? { ...hit, evidenceReceipt: undefined, evidenceReceipts: undefined, meta: { ...hit.meta, origin } } : hit;
    });
    writeFileSync(join(journal.dir, "journal.jsonl"), prefix.map((row) => JSON.stringify(row)).join("\n") + "\n");
    gateRunner.setLoadProviderForTests(() => 0);
    const before = reran(reruns).length;
    await runDaemon(repo, { adapters: [fake], runId, resume: true });
    const post = journal.read().slice(prefix.length);
    const copy = testRows(post)[0]!;
    expect(copy.data).toMatchObject({ reused: true, origin });
    expect(copy.data.load1Mean).toBeUndefined();
    expect(reran(reruns).slice(before)).toEqual([`rerun ${SLOW}`]);
    expect(of(post, "gate-reobserved").map((e) => e.data)).toMatchObject([{ trigger: "host-load", outcome: "passed", titles, files: [SLOW] }]);
    expect(of(post, "task-human").map((e) => e.data.kind)).toEqual(["infra"]);
    expect(of(post, "repair-attempt")).toEqual([]);
    expect(of(post, "task-dispatch")).toEqual([]);
  });
});
