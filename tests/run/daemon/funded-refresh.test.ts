import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { stringify } from "yaml";
import { shq } from "../../../src/adapters/types.js";
import { approve } from "../../../src/cli/commands/approve.js";
import { resetCalmWindowForTests, setCalmWindowForTests } from "../../../src/gates/baseline.js";
import * as gates from "../../../src/gates/run-gates.js";
import { pendingFreshForce, runDaemon } from "../../../src/run/daemon.js";
import { shGitOk } from "../../../src/run/git.js";
import { Journal, physicalLine, type JournalEvent } from "../../../src/run/journal.js";
import { authedModels, COMMIT, makeTestTempDir, setupRepo, T } from "../../helpers/tmprepo.js";

const CHECK = "tests/assertion.test.ts";
const RUN_ID = "run-funded-refresh";
const FRESH = "operator-funded-test-red";
const FAILURE = `FAIL ${CHECK} > reads work: expected one to be two`;
const TIMING_FAILURE = `FAIL ${CHECK} > reads work: Test timed out in 1000 ms.`;
const CERTIFICATE = "runner-level diagnostic: never-started 0; reporter errors 0; runner vitest";
const of = (rows: JournalEvent[], event: string) => rows.filter((e) => e.taskId === "T1" && e.event === event);
const testRows = (rows: JournalEvent[]) => of(rows, "gate-result").filter((e) => e.data.gate === "test");

beforeEach(() => {
  setCalmWindowForTests({ loadProvider: () => 0 });
  gates.setLoadProviderForTests(() => 0);
});
afterEach(() => {
  resetCalmWindowForTests();
  gates.resetLoadProviderForTests();
  vi.restoreAllMocks();
});

async function fixture({ outside = false, review = false, build = false } = {}) {
  const dir = makeTestTempDir("tkr-funded-refresh-");
  const runner = join(dir, "test.sh");
  const log = join(dir, "full-trees");
  const green = join(dir, "green");
  const timing = join(dir, "timing");
  const buildRed = join(dir, "build-red");
  writeFileSync(runner, `[ -f work.txt ] || exit 0
case "$PWD" in *--T1) git rev-parse 'HEAD^{tree}' >> ${shq(log)} ;; esac
[ ! -f ${shq(green)} ] || exit 0
if [ -f ${shq(timing)} ]; then printf '%s\\n' ${shq(TIMING_FAILURE)}; else printf '%s\\n' ${shq(FAILURE)}; fi
exit 1
`);
  // The full gate, receipt, load samples and verdict store run for real. Supply the manifest
  // runner's attribution at settlement, and a reproduced isolated observation of that one file.
  const runGates = gates.runGates;
  vi.spyOn(gates, "runGates").mockImplementation((task, ctx) => runGates(task, {
    ...ctx,
    onGate: async (event) => {
      if (event.phase === "end" && event.result.gate === "test" && !event.result.pass && event.result.meta?.infra !== true) {
        const failure = event.result.details.includes(TIMING_FAILURE) ? TIMING_FAILURE : FAILURE;
        event.result.meta = { ...event.result.meta, classification: "regression", failingFiles: [CHECK], failingTests: [failure] };
        event.result.details += `\n${CERTIFICATE}`;
      }
      await ctx.onGate?.(event);
    },
  }));
  vi.spyOn(gates, "reobserveTestFiles").mockImplementation(async () => ({ gate: "test", pass: false,
    details: existsSync(timing) ? TIMING_FAILURE : FAILURE,
    meta: { classification: "regression", manifest: [CHECK], failingFiles: [CHECK] } }));
  const steps = [
    { shell: `[ -f work.txt ] || { echo one > work.txt && ${COMMIT} work; }`, result: { ok: true, summary: "carry work" } },
    { shell: build ? `rm -f ${shq(buildRed)}` : "true", result: { ok: true, summary: "leave the tree unchanged" } },
  ];
  const { repo, fake } = setupRepo([T("T1", {
    files: outside ? ["work.txt"] : ["work.txt", CHECK],
    gates: ["build", "test", "lint", "evidence", "scope", ...(review ? ["review"] : [])],
  })], { tasks: { T1: steps }, consult: { action: "human", notes: "operator decides" } }, stringify({
    gates: { test: `sh ${shq(runner)}`, ...(build ? { build: `test ! -f ${shq(buildRed)}` } : {}) },
    visibility: { llm: "pane", keepPanes: "forever" },
  }));
  mkdirSync(join(repo, "tests"));
  writeFileSync(join(repo, CHECK), "// The stand-in runner reports this file.\n");
  await shGitOk("git add tests && git commit --no-gpg-sign -m fixture", repo);
  const run = (resume = false, adapter = fake) => runDaemon(repo, { adapters: [adapter], runId: RUN_ID, resume });
  const journal = () => Journal.open(repo, RUN_ID);
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { repo, fake, run, journal, calls, green, timing, buildRed };
}

function expectFundedExecution(rows: JournalEvent[], red: JournalEvent) {
  const approval = of(rows, "task-approved").at(-1)!;
  const force = of(rows, "gate-fresh-forced").filter((e) => e.data.reason === FRESH);
  expect(force.map((e) => e.data)).toEqual([{
    gate: "test", reason: FRESH, approval: approval.ts, approvalLine: physicalLine(rows, rows.indexOf(approval)),
    commit: red.data.commit, tree: red.data.tree, attempt: red.data.attempt,
  }]);
  expect(rows.indexOf(force[0]!)).toBeLessThan(rows.indexOf(red));
  expect(red.data).toMatchObject({ testExecution: "executed", selectionDecision: { scope: "full" } });
  expect(red.data.replayedFromAttempt).toBeUndefined();
  expect(red.data.reused).toBeUndefined();
  const before = rows.slice(0, rows.indexOf(red));
  const otherTree = { ...red, data: { ...red.data, tree: "another-tree" } };
  expect(pendingFreshForce([...before, otherTree], RUN_ID, "T1", red.data.commit)).toMatchObject({ kind: "pending", funded: true });
  expect(pendingFreshForce(rows, RUN_ID, "T1", red.data.commit)).toEqual({ kind: "none" });
}

const journalPath = (journal: Journal) => join(journal.dir, "journal.jsonl");

function keepJournalLines(journal: Journal, count: number) {
  const path = journalPath(journal);
  writeFileSync(path, readFileSync(path, "utf8").split("\n").slice(0, count).join("\n") + "\n");
}

function parkAfterFirstTest(journal: Journal, rows: JournalEvent[], retained: JournalEvent, gate: "test" | "review") {
  keepJournalLines(journal, physicalLine(rows, rows.indexOf(retained)));
  if (gate === "review") journal.append("gate-result", "T1", { gate, pass: false, details: "request changes: review work.txt",
    commit: retained.data.commit, reviewedCommit: retained.data.subjectHead, attempt: retained.data.attempt });
  journal.append("task-human", "T1", { kind: "gate-fail", failedGate: gate, reason: `${gate} asked for changes` });
  journal.append("run-end", undefined, { done: [], human: ["T1"], failed: [], blocked: [] });
}

async function upholdFixture({ outside = false, cacheOnly = false, previousRound = false, timing = false } = {}) {
  const f = await fixture({ outside, review: true });
  if (timing) writeFileSync(f.timing, "timing\n");
  expect((await f.run()).human).toEqual(["T1"]);
  const journal = f.journal();
  const rows = journal.read();
  const retained = testRows(rows).find((e) => e.data.testExecution === "executed" && e.data.pass === false)!;
  expect(retained.data.tree).toMatch(/^[a-f0-9]{40}$/);
  if (cacheOnly) {
    // The full verdict survives independently of its producing journal. The new review park binds
    // after this edit, so its physical-line token remains valid.
    const verdicts = join(f.repo, ".tickmarkr", "verdicts");
    expect(readdirSync(verdicts).some((name) => {
      const { identity, verdict } = JSON.parse(readFileSync(join(verdicts, name), "utf8"));
      return identity.gate === "test" && identity.scope === "battery" && identity.tree === retained.data.tree
        && identity.envParts.selectedSet === undefined && verdict.pass === false;
    })).toBe(true);
    const tests = new Set(testRows(rows));
    writeFileSync(journalPath(journal), rows.filter((e) => !tests.has(e)).map((e) => JSON.stringify(e)).join("\n") + "\n");
  }
  // Keep the real test observation in the most recent round when exercising the automatic lender.
  // Otherwise install a later review-only round over the same tree.
  if (previousRound) parkAfterFirstTest(journal, rows, retained, "review");
  else {
    journal.phaseStart("T1", "gates");
    journal.append("gate-result", "T1", { gate: "review", pass: false, details: "request changes: review work.txt",
      commit: retained.data.commit, reviewedCommit: retained.data.subjectHead, attempt: retained.data.attempt });
    journal.append("task-human", "T1", { kind: "gate-fail", failedGate: "review", reason: "review asked for changes" });
  }
  if (cacheOnly) {
    // Earlier test repairs may have left work from both worker channels. Keep a third
    // independent seat available for the next review without adding a worker candidate.
    const config = join(f.repo, ".tickmarkr", "config.yaml");
    writeFileSync(config, readFileSync(config, "utf8") + "\nrouting: { deny: { workers: { models: [fake-3] } } }\n");
    addThirdSeat(f.fake);
  }
  expect(await approve([RUN_ID, "T1", "--uphold", "--by", "operator"], f.repo)).toContain("upheld the reviewer");
  return { ...f, retained };
}

function addThirdSeat(fake: Awaited<ReturnType<typeof fixture>>["fake"]) {
  const channels = fake.channels.bind(fake);
  vi.spyOn(fake, "channels").mockImplementation((cfg) => [...channels(cfg),
    { adapter: "fake", model: "fake-3", vendor: "fake-c", tier: "frontier", channel: "api" }]);
  const probe = fake.probe.bind(fake);
  vi.spyOn(fake, "probe").mockImplementation(async () => {
    const health = await probe();
    return { ...health, models: [...health.models!, "fake-3"],
      modelAuth: { ...health.modelAuth, ...authedModels(["fake-3"]) } };
  });
}

describe("row 587 (b) through the daemon", { timeout: 120_000 }, () => {
  test("the repair a recheck with on red repair funds executes the full test once on its unchanged tree instead of copying the stored red", async () => {
    const f = await fixture();
    expect((await f.run()).human).toEqual(["T1"]);
    const before = f.calls().length;
    await approve([RUN_ID, "T1", "--recheck", "--on-red", "repair", "--by", "operator"], f.repo);
    await f.run(true);
    const rows = f.journal().read();
    const battery = of(rows, "recheck-battery").at(-1)!;
    expect(battery.data.pass).toBe(false);
    const measured = testRows(rows.slice(0, rows.indexOf(battery))).at(-1)!;
    const afterBattery = rows.slice(rows.indexOf(battery) + 1);
    expect(of(afterBattery, "repair-attempt")[0]?.data.gates).toEqual(["test"]);
    expect(of(afterBattery, "repair-attempt").map((e) => e.data.charge)).toEqual([1, 2]);
    expect(of(afterBattery, "gate-fingerprint-cap")).toEqual([]);
    const dispatch = of(afterBattery, "repair-dispatch")[0]!;
    const funded = testRows(rows.slice(rows.indexOf(dispatch) + 1))[0]!;
    expect(funded.data).toMatchObject({ commit: measured.data.commit, tree: measured.data.tree, pass: false });
    expect(f.calls().slice(before)).toEqual([measured.data.tree, measured.data.tree]);
    expectFundedExecution(rows, funded);
  });

  test("a recheck with a fundable build red refreshes a retained test red in its first worker-backed round", async () => {
    const f = await fixture({ build: true });
    expect((await f.run()).human).toEqual(["T1"]);
    const before = f.calls().length;
    const retained = testRows(f.journal().read())[0]!;
    writeFileSync(f.buildRed, "fail the recheck build\n");
    await approve([RUN_ID, "T1", "--recheck", "--on-red", "repair", "--by", "operator"], f.repo);
    await f.run(true);
    const rows = f.journal().read();
    const battery = of(rows, "recheck-battery").at(-1)!;
    const approval = of(rows, "task-approved").at(-1)!;
    const recheck = rows.slice(rows.indexOf(approval) + 1, rows.indexOf(battery));
    expect(battery.data.pass).toBe(false);
    expect(of(recheck, "gate-result").filter((e) => e.data.pass === false).map((e) => e.data.gate)).toEqual(["build"]);
    const afterBattery = rows.slice(rows.indexOf(battery) + 1);
    const launch = of(afterBattery, "worker-launch")[0]!;
    expect(of(afterBattery.slice(0, afterBattery.indexOf(launch)), "repair-attempt")).toEqual([]);
    const funded = testRows(afterBattery)[0]!;
    expect(funded.data).toMatchObject({ tree: retained.data.tree, pass: false });
    expect(f.calls().slice(before)).toEqual([retained.data.tree]);
    expectFundedExecution(rows, funded);
  });

  test.each([
    { release: "recheck", red: "timeout" },
    { release: "uphold", red: "timeout" },
    { release: "uphold", red: "outside scope" },
  ])("a $release funded round after failover records only its approval force over a prior $red red", async ({ release, red }) => {
    const f = release === "uphold"
      ? await upholdFixture({ outside: red === "outside scope", timing: red === "timeout", previousRound: true })
      : await fixture();
    if (release === "recheck") {
      expect((await f.run()).human).toEqual(["T1"]);
      const journal = f.journal();
      const rows = journal.read();
      parkAfterFirstTest(journal, rows, testRows(rows)[0]!, "test");
      writeFileSync(f.timing, "timeout in the recheck battery\n");
      await approve([RUN_ID, "T1", "--recheck", "--on-red", "repair", "--by", "operator"], f.repo);
    }
    // Keep the current author for the funded round. Provide a separate worker for quota failover.
    addThirdSeat(f.fake);
    const before = f.calls().length;
    const invoke = f.fake.invoke.bind(f.fake);
    vi.spyOn(f.fake, "invoke").mockImplementationOnce(() => {
      writeFileSync(f.green, "green after failover\n");
      return { command: "printf '%s\\n' 'rate limit exceeded'; false" };
    }).mockImplementation(invoke);
    expect((await f.run(true)).done).toEqual(["T1"]);
    const rows = f.journal().read();
    const approval = of(rows, "task-approved").at(-1)!;
    const post = rows.slice(rows.indexOf(approval) + 1);
    const failovers = of(post, "quota-failover");
    const fundedRoute = of(post, "repair-route").find((e) => e.data.phase === "dispatch");
    expect(fundedRoute?.data).toMatchObject({ source: "fake:fake-1", channel: "fake:fake-1" });
    expect(failovers.map((e) => e.data)).toMatchObject([{ from: "fake:fake-1", to: expect.stringMatching(/^fake:fake-[23]$/) }]);
    const [firstLaunch, nextLaunch] = of(post, "worker-launch");
    expect(post.indexOf(firstLaunch!)).toBeLessThan(post.indexOf(failovers[0]!));
    expect(post.indexOf(nextLaunch!)).toBeGreaterThan(post.indexOf(failovers[0]!));
    expect(Number(nextLaunch!.data.attempt)).toBe(Number(firstLaunch!.data.attempt) + 1);
    expect(of(post.slice(post.indexOf(firstLaunch!), post.indexOf(nextLaunch!)), "phase-start").some((e) => e.data.phase === "gates")).toBe(false);
    const beforeLaunch = rows.slice(0, rows.indexOf(firstLaunch!));
    const previous = testRows(beforeLaunch).at(-1)!;
    const funded = testRows(rows.slice(rows.indexOf(nextLaunch!) + 1))[0]!;
    expect(previous.data).toMatchObject({ attempt: firstLaunch!.data.attempt, pass: false });
    expect(funded.data).toMatchObject({ commit: previous.data.commit, tree: previous.data.tree, pass: true });
    expect(of(post, "gate-fresh-forced").map((e) => e.data.reason)).toEqual([FRESH]);
    expect(f.calls().slice(before)).toEqual(Array(release === "recheck" ? 2 : 1).fill(previous.data.tree));
    expectFundedExecution(rows, funded);
  });

  test("the attempt an uphold funds executes the full test once on its unchanged tree instead of copying the stored red", async () => {
    const f = await upholdFixture({ cacheOnly: true });
    expect(testRows(f.journal().read())).toEqual([]);
    const before = f.calls().length;
    writeFileSync(f.green, "green\n");
    expect((await f.run(true)).done).toEqual(["T1"]);
    const rows = f.journal().read();
    const [funded] = testRows(rows);
    expect(testRows(rows)).toHaveLength(1);
    expect(funded!.data).toMatchObject({ tree: f.retained.data.tree, pass: true });
    expect(f.calls().slice(before)).toEqual([f.retained.data.tree]);
    expectFundedExecution(rows, funded!);
  });

  test("a funded round's red reproduced wholly outside the task's files parks gate fail and owes no second execution under that approval", async () => {
    const f = await upholdFixture({ outside: true });
    const before = f.calls().length;
    expect((await f.run(true)).human).toEqual(["T1"]);
    const journal = f.journal();
    const rows = journal.read();
    const funded = testRows(rows).at(-1)!;
    const park = of(rows, "task-human").at(-1)!;
    expect(funded.data).toMatchObject({ tree: f.retained.data.tree, pass: false, failingFiles: [CHECK] });
    expect(f.calls().slice(before)).toEqual([f.retained.data.tree]);
    expectFundedExecution(rows, funded);
    expect(of(rows, "gate-reobserved").at(-1)?.data).toMatchObject({ trigger: "outside-scope", outcome: "reproduced" });
    expect(park.data.kind).toBe("gate-fail");
    const wording = "a fresh re-execution of the unchanged subject failed again only in files outside files[]";
    expect(park.data.reason).toContain(wording);

    // Reenter gate recovery after the full result and before settlement, with the same approval
    // and red still present. This is another eligible battery boundary if the force is rearmed.
    const cut = physicalLine(rows, rows.indexOf(park)) - 1;
    keepJournalLines(journal, cut);
    expect((await f.run(true)).human).toEqual(["T1"]);
    const later = journal.read();
    expect(of(later.slice(cut), "worktree-recreation")).toHaveLength(1);
    expect(of(later, "gate-fresh-forced")).toEqual(of(rows, "gate-fresh-forced"));
    expect(testRows(later)).toEqual(testRows(rows));
    expect(f.calls().slice(before)).toEqual([f.retained.data.tree]);
    expect(of(later, "task-human").at(-1)?.data.reason).toContain(wording);
  });

  test("a test red stamped not reusable is executed again by the next round at the same commit instead of replayed from the journal", async () => {
    gates.setLoadProviderForTests(() => 2 * availableParallelism());
    const f = await fixture();
    expect((await f.run()).human).toEqual(["T1"]);
    const journal = f.journal();
    const rows = journal.read();
    const [first, next] = testRows(rows);
    const expected = { notReusable: "mean-load", testExecution: "executed", commit: first!.data.commit, tree: first!.data.tree };
    expect(first!.data).toMatchObject(expected);
    expect(next!.data).toMatchObject(expected);
    expect(of(rows, "gate-replayed").filter((e) => e.data.gate === "test")).toEqual([]);
    const repair = of(rows, "repair-attempt")[0]!;
    expect(rows.indexOf(repair)).toBeGreaterThan(rows.indexOf(first!));
    expect(rows.indexOf(repair)).toBeLessThan(rows.indexOf(next!));
    expect(f.calls().slice(0, 2)).toEqual([first!.data.tree, first!.data.tree]);

    // Model a completed engagement which stopped after funding the repair. The next engagement
    // dispatches it over the persisted stamp and has the same no-commit journal lender available.
    const line = physicalLine(rows, rows.indexOf(repair));
    keepJournalLines(journal, line);
    journal.append("run-end", undefined, { done: [], human: [], failed: [], blocked: [] });
    const before = f.calls().length;
    await f.run(true);
    const later = journal.read().slice(line + 1);
    expect(of(later, "repair-dispatch").length).toBeGreaterThan(0);
    expect(testRows(later)[0]?.data).toMatchObject(expected);
    expect(of(later, "gate-replayed").filter((e) => e.data.gate === "test")).toEqual([]);
    expect(f.calls()[before]).toBe(first!.data.tree);
  });

  test("an automatic repair after an ordinary assertion red still reuses the stored red at the identical tree", async () => {
    const f = await fixture();
    expect((await f.run()).human).toEqual(["T1"]);
    const rows = f.journal().read();
    const [first, next] = testRows(rows);
    expect(first!.data).toMatchObject({ pass: false, testExecution: "executed" });
    expect(first!.data.notReusable).toBeUndefined();
    expect(next!.data).toMatchObject({ pass: false, commit: first!.data.commit, tree: first!.data.tree, testExecution: "reused",
      replayedFromAttempt: first!.data.attempt });
    expect(of(rows, "gate-reused-verdict").find((e) => e.data.gate === "test")?.data).toMatchObject({ pass: false, tree: first!.data.tree });
    expect(of(rows, "repair-dispatch").length).toBeGreaterThan(0);
    expect(of(rows, "gate-fresh-forced")).toEqual([]);
    expect(f.calls()).toEqual([first!.data.tree]);
  });
});
