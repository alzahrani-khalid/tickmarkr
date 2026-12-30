import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { parse, parseDocument } from "yaml";
import { readRunBoard } from "../../src/board/read.js";
import { approve } from "../../src/cli/commands/approve.js";
import { report } from "../../src/cli/commands/report.js";
import { finalRail } from "../../src/cli/commands/run.js";
import { decisionEventsFromJournal, status } from "../../src/cli/commands/status.js";
import { statusSnapshot } from "../../src/cli/commands/status-snapshot.js";
import { verify } from "../../src/cli/commands/verify.js";
import { loadConfig, repoOverlayPath } from "../../src/config/config.js";
import { graphDefinitionHash, loadGraph, saveGraph, setStatus, tickmarkrDir } from "../../src/graph/graph.js";
import { verificationProtocol } from "../../src/run/git.js";
import { hasUnconfiguredTestProof, isUnconfiguredProof } from "../../src/run/outcome.js";
import { formatSummary, restoreGateRow, runDaemon, runEndTipProof } from "../../src/run/daemon.js";
import { summarize } from "../../src/board/summarize.js";
import { foldOwedChecks, Journal, owedSubject } from "../../src/run/journal.js";
import { recordedTestIntent, resolveTestIntent } from "../../src/run/test-intent.js";
import { deriveRunCockpitData } from "../../src/tui/cockpit/derive.js";
import { RECORD_SCHEMA, type CiRecord } from "../../scripts/ci/reporter.js";
import { CLASS_A_DRY_ACTIVATION_EXCEPTIONS, CLASS_A_FILES, checkClassARecords } from "../helpers/class-a-inventory.js";
import { COMMIT, NO_TESTS_DECLARATION, setupRepo, T } from "../helpers/tmprepo.js";

const command = "test -f base.txt";
const task = T("T1", { files: ["work.txt"], gates: ["build", "lint", "test", "evidence", "scope"] });
const script = {
  tasks: { T1: [{ shell: `echo done > work.txt && ${COMMIT} work`, result: { ok: true, summary: "done" } }] },
};

test("fresh run refuses unresolved test intent before integration creation and prints the command and declaration remedies", async () => {
  const runId = "run-refuse-intent";
  const cases = [
    {},
    { yaml: "gates: { tipTest: 'test -f base.txt' }\n" },
    { yaml: "gates: { test: '  ' }\n", testScript: " " },
  ];
  for (const { yaml, testScript } of cases) {
    const { repo, fake } = setupRepo([task], script, yaml, { declareNoTests: false });
    if (testScript !== undefined) {
      writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: testScript } }));
    }
    const rows: string[] = [];
    const refs = () => execFileSync("git", ["for-each-ref", "refs/heads"], { cwd: repo, encoding: "utf8" });
    const before = refs();

    await expect(runDaemon(repo, { runId, adapters: [fake], narrate: row => rows.push(row.event) }))
      .rejects.toThrow(/unresolved test intent.*gates\.test.*project test script.*gates\.noTests: true/);
    expect(refs()).toBe(before);
    expect(existsSync(join(tickmarkrDir(repo), "runs", runId))).toBe(false);
    expect(rows).toEqual([]);
  }
});

test("explicit and autodetected commands keep configured verification while an absent command with a declaration records declared no tests", async () => {
  const cases = [
    { name: "explicit", yaml: `gates: { test: '${command}' }\n`, expected: command, script: "exit 88" },
    { name: "autodetected", yaml: "gates: { test: '  ' }\n", expected: "npm run -s test", script: command },
    { name: "declared", yaml: "", expected: undefined, script: undefined },
  ];
  for (const cell of cases) {
    const { repo, fake } = setupRepo([task], script, cell.yaml);
    if (cell.script !== undefined) {
      writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: cell.script } }));
      execFileSync("git", ["add", "package.json"], { cwd: repo });
      execFileSync("git", ["commit", "--no-gpg-sign", "-m", "test script"], { cwd: repo });
    }
    const runId = `run-intent-${cell.name}`;
    const result = await runDaemon(repo, { runId, adapters: [fake] });
    expect(result.done).toEqual(["T1"]);
    const journal = Journal.open(repo, runId);
    const rows = journal.read();
    const intent = cell.expected === undefined ? "declared-no-tests" : "configured";
    const start = rows.find(row => row.event === "run-start")!;
    expect(start.data.testIntent).toBe(intent);
    expect(start.data.commands).toEqual(cell.expected === undefined ? {} : { test: cell.expected });
    const baseline = JSON.parse(readFileSync(join(journal.dir, "baseline.json"), "utf8"));
    const verdicts = rows.filter(row => row.event === "gate-result" && row.data.gate === "test");
    if (cell.expected === undefined) {
      expect(baseline.commands).not.toHaveProperty("test");
      expect(verdicts.every(row => row.data.skipped === true)).toBe(true);
    } else {
      expect(baseline.commands.test).toBeDefined();
      expect(verdicts.some(row => row.data.pass === true && !row.data.skipped)).toBe(true);
    }
  }
}, 60_000);

test("setupRepo declares no tests once and a run with command drift or no legacy declaration receives no new exemption", async () => {
  const { repo, fake } = setupRepo([task], script, `gates:\n  test: '${command}'\n`);
  const path = repoOverlayPath(repo);
  const yaml = readFileSync(path, "utf8");
  expect(yaml.match(/noTests:/g)).toHaveLength(1);
  expect(parse(yaml).gates).toEqual({ test: command, ...NO_TESTS_DECLARATION });
  expect(loadConfig(repo).gates.noTests).toBe(true);
  const defaultRepo = setupRepo([task], script).repo;
  const defaultPath = repoOverlayPath(defaultRepo);
  const defaultYaml = readFileSync(defaultPath, "utf8");
  expect(parse(defaultYaml).gates).toEqual(NO_TESTS_DECLARATION);
  expect(defaultYaml.match(/"noTests":/g)).toHaveLength(1);
  expect(parse(defaultYaml + `gates: { test: '${command}' }\n`).gates).toEqual({ test: command });
  const control = setupRepo([task], script, "", { declareNoTests: false });
  expect(loadConfig(control.repo).gates.noTests).toBeUndefined();
  writeFileSync(repoOverlayPath(control.repo), "gates: { noTests: false }\n");
  expect(() => loadConfig(control.repo)).toThrow(/gates\.noTests/);

  const runId = "run-intent-drift";
  expect((await runDaemon(repo, { runId, adapters: [fake] })).done).toEqual(["T1"]);
  const journal = Journal.open(repo, runId);
  const resolve = () => resolveTestIntent(repo, loadConfig(repo));
  expect(recordedTestIntent(journal.read(), resolve())).toEqual({ kind: "configured" });

  const overlay = parseDocument(yaml);
  overlay.setIn(["gates", "test"], "test -d .");
  writeFileSync(path, overlay.toString());
  expect(recordedTestIntent(journal.read(), resolve())).toEqual({ kind: "park", reason: "drift" });
  overlay.deleteIn(["gates", "test"]);
  writeFileSync(path, overlay.toString());
  expect(resolve().intent).toBe("declared-no-tests");
  await runDaemon(repo, { runId, adapters: [fake], resume: true });
  const rows = journal.read();
  expect(rows.filter(row => row.event === "run-start").map(row => row.data.testIntent)).toEqual(["configured"]);
  expect(recordedTestIntent(rows, resolve())).toEqual({ kind: "park", reason: "drift" });

  const unstamped = rows.map(row => row.event === "run-start"
    ? { ...row, data: { ...row.data, testIntent: undefined } }
    : { ...row, data: { ...row.data, testIntent: "declared-no-tests" } });
  expect(recordedTestIntent(unstamped, resolve())).toEqual({ kind: "park", reason: "legacy" });
  const mismatched = rows.map(row => row.event === "run-start"
    ? { ...row, data: { ...row.data, testIntent: "declared-no-tests" } } : row);
  expect(recordedTestIntent(mismatched, resolve())).toEqual({ kind: "park", reason: "mismatch" });

  const declared = rows.map(row => row.event === "run-start"
    ? { ...row, data: { ...row.data, testIntent: "declared-no-tests", commands: {} } } : row);
  expect(recordedTestIntent(declared, resolve())).toEqual({ kind: "declared-no-tests" });
  overlay.setIn(["gates", "tipTest"], command);
  writeFileSync(path, overlay.toString());
  expect(recordedTestIntent(declared, resolve())).toEqual({ kind: "park", reason: "drift" });
  overlay.setIn(["gates", "test"], command);
  writeFileSync(path, overlay.toString());
  expect(recordedTestIntent(declared, resolve())).toEqual({ kind: "park", reason: "drift" });
}, 60_000);

const git = (repo: string, ...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const verifyArgs = ["--base", "main", "--no-review", "--no-acceptance"];
const jsonVerify = async (repo: string, ...args: string[]) => {
  const result = await verify([...verifyArgs, "--json", ...args], repo);
  const doc = JSON.parse(result.out);
  // v3.0.0: nothing failed in any of these. Where no test ran and nobody said that there are none, it is not green.
  expect(result.code, result.out).toBe(doc.verdict === "GREEN" ? 0 : 3);
  return doc;
};

test("test: plain and recorded verify on one checkout with conflicting historical intent each report their own disposition", async () => {
  const { repo, fake } = setupRepo([task], script);
  const runId = "run-verified-declaration";
  const run = await runDaemon(repo, { adapters: [fake], runId });
  git(repo, "checkout", "--detach", run.branch);
  const head = git(repo, "rev-parse", "HEAD");

  const historical = Journal.create(repo, "run-configured-history");
  historical.append("run-start", undefined, { testIntent: "configured", commands: { test: command }, baseRef: git(repo, "rev-parse", "main") });
  historical.append("merge", "T1", { commit: head, from: git(repo, "rev-parse", "main") });
  const plain = await jsonVerify(repo);
  expect(plain).toMatchObject({ head, verdict: "GREEN", testIntent: { kind: "declared-no-tests" }, testProof: { kind: "unconfigured" } });
  expect(await jsonVerify(repo, "--record", runId, "--task", "T1")).toMatchObject({ head, testProof: { kind: "unconfigured" } });

  const conflicting = await jsonVerify(repo, "--record", "run-configured-history", "--task", "T1");
  expect(conflicting.testIntent).toEqual({ kind: "park", reason: "drift" });
  expect(conflicting).toMatchObject({ verdict: "INCOMPLETE", notRun: [{ gate: "test", why: "run-configured-history ran with another test setting than this project has now, and no test ran here" }] });
  expect(conflicting).not.toHaveProperty("testProof");
  expect(conflicting.results.find((row: { gate: string }) => row.gate === "test")).toMatchObject({ meta: { skipped: true } });

  git(repo, "commit", "--allow-empty", "--no-gpg-sign", "-m", "different commit");
  const wrongSubject = await jsonVerify(repo, "--record", runId, "--task", "T1");
  expect(wrongSubject.testIntent).toEqual({ kind: "park", reason: "subject" });
  expect(wrongSubject).not.toHaveProperty("testProof");
  expect((await jsonVerify(repo)).testProof).toEqual({ kind: "unconfigured" });
  writeFileSync(repoOverlayPath(repo), "gates: {}\n");
  expect(await jsonVerify(repo)).toMatchObject({ testIntent: { kind: "absent" }, verdict: "INCOMPLETE", green: false, notRun: [{ gate: "test" }] });
}, 120_000);

test("test: declared no tests reads as unconfigured proof in journal status board verify and report with no passing test evidence", async () => {
  const { repo, fake } = setupRepo([task], script);
  const runId = "run-unconfigured-proof";
  const run = await runDaemon(repo, { adapters: [fake], runId });
  expect(run).toMatchObject({ done: ["T1"], testProof: { kind: "unconfigured" } });
  expect(run).not.toHaveProperty("tipVerify");
  expect(formatSummary(run)).toContain("unconfigured proof");
  expect(finalRail(run, repo)).toBe("\nexecution complete, outstanding 0");
  const journal = Journal.open(repo, runId);
  const rows = journal.read();
  const end = rows.findLast(row => row.event === "run-end");
  expect(end).toMatchObject({ event: "run-end", data: { testProof: { kind: "unconfigured" }, commandFreeTip: expect.any(String) } });
  const checks = rows.filter(row => row.data.gate === "test");
  expect(checks).toHaveLength(1);
  expect(checks[0]).toMatchObject({ event: "gate-result", taskId: "T1", data: {
    skipped: true, details: "unconfigured proof", testProof: { kind: "unconfigured" },
  } });
  for (const key of ["pass", "testExecution", "cmd", "cached", "reused", "tree", "evidenceReceipt", "fullSuite"]) {
    expect(checks[0]!.data).not.toHaveProperty(key);
  }
  const testRow = checks[0]!.data;
  expect(hasUnconfiguredTestProof(testRow)).toBe(true);
  expect(hasUnconfiguredTestProof({ ...testRow, pass: true })).toBe(false);
  expect(restoreGateRow(testRow)).toMatchObject({ pass: false, meta: { skipped: true, testProof: { kind: "unconfigured" } } });
  const cockpit = deriveRunCockpitData({
    fileName: `${runId}.journal.jsonl`, raw: readFileSync(join(journal.dir, "journal.jsonl"), "utf8"),
  }, "test");
  const cockpitTest = cockpit.gateRows.find(row => row.gate === "test");
  expect(cockpitTest).toMatchObject({ state: "neutral", details: "unconfigured proof" });
  expect(cockpitTest).not.toHaveProperty("pass");
  const gateRows = rows.filter(row => row.event === "gate-result");
  const otherPasses = gateRows.filter(row => row.data.gate !== "test" && row.data.pass === true);
  expect(cockpit.passRate.value).toBe(Math.round(otherPasses.length / gateRows.length * 100));
  expect(rows.some(row => row.event.startsWith("tip-verify"))).toBe(false);
  expect(await status([runId], repo)).toContain("unconfigured proof");
  expect(await status([runId, "--oneline"], repo)).toContain("unconfigured proof");
  expect(statusSnapshot(repo, runId)).toMatchObject({
    verdict: { currentTip: "not required" },
    tasks: [{ id: "T1", gates: { test: "not-run" }, now: { phase: expect.stringContaining("unconfigured proof") } }],
  });
  expect(decisionEventsFromJournal(rows, runId)).toContainEqual(expect.objectContaining({
    type: "gate-verdict", gate: "test", verdict: "skipped", kind: "unconfigured", reason: "unconfigured proof",
  }));
  const board = readRunBoard(repo, [], [], Date.now() / 1000);
  if ("empty" in board) throw new Error(board.empty);
  expect(board.ended).toMatchObject({ testProof: { kind: "unconfigured" }, tipVerify: "unconfigured proof" });
  expect(board.tasks[0]).toMatchObject({ testProof: { kind: "unconfigured" }, now: expect.stringContaining("unconfigured proof") });
  expect(board.tasks[0]?.gates).not.toHaveProperty("test");
  expect(await report([runId], repo)).toContain("unconfigured proof");
  const markdown = await report([runId, "--md"], repo);
  expect(markdown).toContain("- test: unconfigured proof");
  expect(markdown).not.toContain("test: pass");
  const bundle = join(journal.dir, "proof.json");
  await report([runId, "--bundle", bundle], repo);
  const packet = JSON.parse(readFileSync(bundle, "utf8"));
  expect(packet.testProof).toEqual({ kind: "unconfigured" });
  expect(packet.tasks[0].gates.find((row: { gate: string }) => row.gate === "test")).toMatchObject({
    pass: false, details: "unconfigured proof", testProof: { kind: "unconfigured" },
  });

  git(repo, "checkout", "--detach", run.branch);
  const verified = await jsonVerify(repo, "--record", runId);
  const testResult = verified.results.find((row: { gate: string }) => row.gate === "test");
  expect(testResult).toEqual({ gate: "test", details: "unconfigured proof", meta: { testProof: { kind: "unconfigured" } } });
  expect(JSON.parse(readFileSync(verified.artifactPath, "utf8")).gateRows).toContainEqual(testResult);
  expect((await verify(verifyArgs, repo)).out).toContain("test — unconfigured proof");
}, 120_000);

test("test: configured legacy and drifted runs retain their own proof disposition and an executed tip check remains separately attributed", async () => {
  const configured = setupRepo([task], script, `gates: { test: '${command}' }\n`);
  const configuredId = "run-executed-proof";
  const configuredRun = await runDaemon(configured.repo, { adapters: [configured.fake], runId: configuredId });
  const configuredRows = Journal.open(configured.repo, configuredId).read();
  expect(configuredRows.find(row => row.event === "gate-result" && row.data.gate === "test")?.data).toMatchObject({ pass: true, testExecution: "executed" });
  expect(configuredRun).not.toHaveProperty("testProof");
  git(configured.repo, "checkout", "--detach", configuredRun.branch);
  const legacy = Journal.create(configured.repo, "run-legacy-intent");
  legacy.append("run-start", undefined, { commands: {} });
  writeFileSync(repoOverlayPath(configured.repo), "gates: { noTests: true }\n");
  const legacyResult = await jsonVerify(configured.repo, "--record", "run-legacy-intent");
  expect(legacyResult.testIntent).toEqual({ kind: "park", reason: "legacy" });
  expect(legacyResult).not.toHaveProperty("testProof");

  const { repo, fake } = setupRepo([task], script, "gates: { tipTest: 'test -f base.txt' }\n");
  const runId = "run-tip-only-proof";
  const run = await runDaemon(repo, { adapters: [fake], runId });
  const journal = Journal.open(repo, runId);
  expect(run).toMatchObject({ done: ["T1"], testProof: { kind: "unconfigured" }, tipVerify: "passed",
    tipProof: { kind: "fresh", gates: [{ gate: "test", kind: "fresh", tipOnly: true }] } });
  const tip = journal.read().find(row => row.event === "tip-verify");
  expect(tip).toMatchObject({ data: { gate: "test", cmd: command, pass: true, tipOnly: true } });
  expect(tip?.data).not.toHaveProperty("testProof");
  expect(tip?.data).not.toHaveProperty("cached");
  const board = readRunBoard(repo, [], [], Date.now() / 1000);
  expect(board).toMatchObject({ ended: { tipVerify: "passed", testProof: { kind: "unconfigured" },
    tipProof: { kind: "fresh", gates: [{ gate: "test", tipOnly: true, kind: "fresh" }] } } });
  expect(await report([runId, "--md"], repo)).toContain("tip-only test: verified fresh");
  const bundle = join(journal.dir, "proof.json");
  await report([runId, "--bundle", bundle], repo);
  expect(JSON.parse(readFileSync(bundle, "utf8"))).toMatchObject({
    testProof: { kind: "unconfigured" },
    tipProof: { kind: "fresh", gates: [{ gate: "test", kind: "fresh", tipOnly: true }] },
  });
  expect(await status([runId], repo)).toContain("tip-only test passed");
  writeFileSync(repoOverlayPath(repo), "gates: { noTests: true }\n");
  const resumed = await runDaemon(repo, { adapters: [fake], runId, resume: true });
  expect(resumed).not.toHaveProperty("testProof");
  expect(resumed).not.toHaveProperty("tipVerify");
  expect(recordedTestIntent(journal.read(), resolveTestIntent(repo, loadConfig(repo)))).toEqual({ kind: "park", reason: "drift" });

  const red = setupRepo([task], script, "gates: { tipTest: 'test ! -f work.txt' }\n");
  const failed = await runDaemon(red.repo, { adapters: [red.fake], runId: "run-red-tip-only" });
  expect(failed).toMatchObject({ done: ["T1"], testProof: { kind: "unconfigured" }, tipVerify: "failed",
    tipProof: { kind: "failed", tipOnlyTestFailed: true } });
  expect(formatSummary(failed)).toContain("tip-only test: FAILED");
  expect(await status(["run-red-tip-only", "--oneline"], red.repo)).toContain("tip-only test failed");
  expect(await report(["run-red-tip-only", "--md"], red.repo)).toContain("tip-only test failed");

  const pending = setupRepo([{ ...task, humanGate: true }], script, `gates: { test: '${command}' }\n`);
  const pendingId = "run-drifted-before-publication";
  expect((await runDaemon(pending.repo, { adapters: [pending.fake], runId: pendingId, approvalWindowMs: 0 })).human).toEqual(["T1"]);
  await approve([pendingId, "T1", "--by", "operator", "--reason", "start the task"], pending.repo);
  writeFileSync(repoOverlayPath(pending.repo), "gates: { noTests: true }\n");
  const parked = await runDaemon(pending.repo, { adapters: [pending.fake], runId: pendingId, resume: true, approvalWindowMs: 0 });
  expect(parked).toMatchObject({ done: [], human: ["T1"] });
  expect(parked).not.toHaveProperty("testProof");
  expect(greenCommandlessTest(Journal.open(pending.repo, pendingId).read())).toEqual([]);
  const parkedBoard = readRunBoard(pending.repo, [], [], Date.now() / 1000);
  if ("empty" in parkedBoard) throw new Error(parkedBoard.empty);
  expect(parkedBoard.tasks[0]?.gates.test).not.toBe("pass");
  expect(Journal.open(pending.repo, pendingId).read()).toContainEqual(expect.objectContaining({
    event: "task-human", taskId: "T1", data: expect.objectContaining({ reason: expect.stringContaining("publication requires an executable test command") }),
  }));
}, 120_000);

test("test: declaring no tests cannot satisfy an executable acceptance oracle or an independently owed test check", async () => {
  const oracleTask = { ...task, gates: [...task.gates, "acceptance"], acceptance: [{ oracle: "test", test: "must run" }] };
  const { repo, fake } = setupRepo([oracleTask], script);
  const runId = "run-oracle-needs-execution";
  const run = await runDaemon(repo, { adapters: [fake], runId });
  expect(run.done).toEqual([]);
  const rows = Journal.open(repo, runId).read();
  expect(rows.find(row => row.event === "gate-result" && row.data.gate === "acceptance")?.data)
    .toMatchObject({ pass: false, details: expect.stringContaining("no test command configured") });
  expect(rows.some(row => row.event === "merge")).toBe(false);

  const owedRepo = setupRepo([task], script).repo;
  const owedId = "run-declared-with-test-debt";
  const base = git(owedRepo, "rev-parse", "main");
  git(owedRepo, "branch", `tickmarkr/${owedId}`, base);
  git(owedRepo, "checkout", "-b", `tickmarkr/${owedId}--T1`, base);
  writeFileSync(join(owedRepo, "work.txt"), "work\n");
  git(owedRepo, "add", "work.txt");
  git(owedRepo, "commit", "--no-gpg-sign", "-m", "work");
  const head = git(owedRepo, "rev-parse", "HEAD");
  const journal = Journal.create(owedRepo, owedId);
  journal.append("run-start", undefined, { baseRef: base, commands: {}, testIntent: "declared-no-tests" });
  journal.append("task-dispatch", "T1", { base, attempt: 1, assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" } });
  journal.append("worker-launch", "T1", {});
  journal.append("gate-result", "T1", { gate: "test", pass: false, details: "red", commit: owedSubject(owedRepo, base, head) });
  journal.append("task-human", "T1", { kind: "gate-fail", reason: "operator decision required" });
  await approve([owedId, "T1", "--waive", "--by", "operator", "--reason", "accept risk"], owedRepo);
  const before = foldOwedChecks(journal.read(), owedRepo);
  expect(before).toMatchObject({ known: true, debt: 1, outstanding: [{ gate: "test", head }] });
  const refused = await verify([...verifyArgs, "--record", owedId, "--task", "T1"], owedRepo);
  expect(refused).toMatchObject({ code: 2, out: expect.stringContaining("requires an executable test command") });
  expect(foldOwedChecks(journal.read(), owedRepo)).toEqual(before);
}, 120_000);

const seedParkedRun = (runId: string, intent: unknown, prior: Record<string, unknown>, humanKind?: string) => {
  const seeded = setupRepo([task], script);
  const { repo } = seeded;
  const base = git(repo, "rev-parse", "main");
  git(repo, "branch", `tickmarkr/${runId}`, base);
  git(repo, "checkout", "-b", `tickmarkr/${runId}--T1`, base);
  writeFileSync(join(repo, "work.txt"), "work\n");
  git(repo, "add", "work.txt");
  git(repo, "commit", "--no-gpg-sign", "-m", "work");
  const head = git(repo, "rev-parse", "HEAD");
  const tree = git(repo, "rev-parse", "HEAD^{tree}");
  git(repo, "checkout", "main");
  const journal = Journal.create(repo, runId);
  journal.append("run-start", undefined, { baseRef: base, commands: {}, testIntent: intent,
    graphDefinitionHash: graphDefinitionHash(loadGraph(repo)), branch: `tickmarkr/${runId}` });
  journal.append("task-dispatch", "T1", { base, attempt: 0, assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" } });
  journal.append("worker-launch", "T1", {});
  journal.append("worker-result", "T1", { ok: true, summary: "done", deviations: [] });
  journal.append("phase-start", "T1", { phase: "gates" });
  journal.append("gate-result", "T1", { gate: "test", details: "", commit: head, attempt: 0, subjectHead: head, tree,
    verification: verificationProtocol(process.env, repo), ...prior });
  if (humanKind) journal.append("task-human", "T1", { kind: humanKind, reason: "test: operator decision required" });
  writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify({ commands: {} }));
  return { ...seeded, journal };
};

const greenCommandlessTest = (rows: readonly { event: string; data: Record<string, unknown> }[]) =>
  rows.filter(row => row.event === "gate-result" && row.data.gate === "test" && row.data.pass === true && !isUnconfiguredProof(row.data.testProof));

test("resume under invalid test intent reobserves a standing merge without gating or publishing", async () => {
  for (const intent of ["drift", "mismatch"] as const) {
    const runId = `run-standing-merge-${intent}`;
    const { repo, fake } = setupRepo([task], script, `gates: { test: '${command}' }\nvisibility: { keepPanes: forever }\n`);
    const telemetry = Journal.prototype.telemetry;
    const interrupted = vi.spyOn(Journal.prototype, "telemetry").mockImplementation(function (this: Journal, row) {
      if (row.taskId === "T1" && row.outcome === "done") throw new Error("interrupted after publication");
      telemetry.call(this, row);
    });
    try {
      const first = await runDaemon(repo, { adapters: [fake], runId, approvalWindowMs: 0 });
      expect(first.done).toEqual(["T1"]);
    } finally {
      interrupted.mockRestore();
    }
    const journal = Journal.open(repo, runId);
    const file = join(journal.dir, "journal.jsonl");
    const rows = readFileSync(file, "utf8").trimEnd().split("\n");
    const mergeIndex = rows.findIndex(line => JSON.parse(line).event === "merge");
    expect(mergeIndex).toBeGreaterThan(0);
    // Since v2.49.0 a failure after the merge leaves the task done. An earlier version wrote task-failed there.
    const failureIndex = rows.findIndex(line => JSON.parse(line).event === "post-merge-failed");
    expect(failureIndex).toBeGreaterThan(mergeIndex);
    rows[failureIndex] = JSON.stringify({ ...JSON.parse(rows[failureIndex]!), event: "task-failed" });
    const prefix = rows.slice(0, failureIndex + 1);
    if (intent === "mismatch") {
      const startIndex = prefix.findIndex(line => JSON.parse(line).event === "run-start");
      const start = JSON.parse(prefix[startIndex]!);
      start.data.testIntent = "invalid";
      prefix[startIndex] = JSON.stringify(start);
    }
    writeFileSync(file, prefix.join("\n") + "\n");
    saveGraph(repo, setStatus(loadGraph(repo), "T1", "pending"));
    writeFileSync(repoOverlayPath(repo), "gates: { noTests: true }\nvisibility: { keepPanes: forever }\n");
    const branch = `tickmarkr/${runId}`;
    const reflog = git(repo, "reflog", "show", "--format=%H", branch);
    const resumed = await runDaemon(repo, { adapters: [fake], runId, resume: true, approvalWindowMs: 0 });
    expect(resumed.done, intent).toEqual(["T1"]);
    expect(resumed).not.toHaveProperty("testProof");
    const replay = journal.read().slice(prefix.length);
    expect(replay.filter(row => row.event === "task-done").map(row => row.taskId)).toEqual(["T1"]);
    expect(replay.filter(row => ["task-dispatch", "gate-result", "merge"].includes(row.event))).toEqual([]);
    expect(git(repo, "reflog", "show", "--format=%H", branch)).toBe(reflog);
  }
}, 120_000);

test("a mismatched fresh or resumed intent and a declared no-tests recheck never journal or publish a green commandless test", async () => {
  const masked = setupRepo([task], script, `gates: { tipTest: "TOKEN=ghp_${"a".repeat(36)} test -f base.txt" }\n`);
  const maskedRun = await runDaemon(masked.repo, { adapters: [masked.fake], runId: "run-masked-intent", approvalWindowMs: 0 });
  expect(maskedRun.done).toEqual([]);
  expect(maskedRun).not.toHaveProperty("testProof");
  const maskedRows = Journal.open(masked.repo, "run-masked-intent").read();
  expect(greenCommandlessTest(maskedRows)).toEqual([]);
  expect(maskedRows.some(row => row.event === "merge")).toBe(false);
  expect(maskedRows).toContainEqual(expect.objectContaining({ event: "task-human",
    data: expect.objectContaining({ reason: expect.stringContaining("publication requires an executable test command") }) }));

  const bogus = seedParkedRun("run-bogus-intent", "bogus", { pass: true, skipped: true });
  const bogusRun = await runDaemon(bogus.repo, { adapters: [bogus.fake], runId: "run-bogus-intent", resume: true, approvalWindowMs: 0 });
  expect(bogusRun.done).toEqual([]);
  expect(greenCommandlessTest(bogus.journal.read())).toHaveLength(1);
  expect(bogus.journal.read().some(row => row.event === "merge")).toBe(false);

  const recheck = seedParkedRun("run-declared-recheck", "declared-no-tests",
    { pass: false, details: "infra", infra: true, infraStructured: true, testExecution: "unexecuted" }, "infra");
  await approve(["run-declared-recheck", "T1", "--recheck", "--by", "operator", "--reason", "recheck"], recheck.repo);
  await runDaemon(recheck.repo, { adapters: [recheck.fake], runId: "run-declared-recheck", resume: true, approvalWindowMs: 0 });
  const rechecked = recheck.journal.read().filter(row => row.event === "gate-result" && row.data.gate === "test").slice(1);
  expect(rechecked.length).toBeGreaterThan(0);
  for (const row of rechecked) {
    expect(row.data).toMatchObject({ skipped: true, testProof: { kind: "unconfigured" } });
    expect(row.data).not.toHaveProperty("pass");
    expect(row.data).not.toHaveProperty("testExecution");
  }
}, 120_000);

test("a reopened close projects no unconfigured proof and tip-only test failures stay attributed on every reader", async () => {
  const { repo, fake } = setupRepo([task], script);
  const runId = "run-reopened-close";
  expect((await runDaemon(repo, { adapters: [fake], runId })).testProof).toEqual({ kind: "unconfigured" });
  const journal = Journal.open(repo, runId);
  expect(await report([runId, "--md"], repo)).toContain("test unconfigured proof");
  journal.append("run-resume", undefined, { runId });
  expect(await report([runId], repo)).not.toContain("test unconfigured proof");
  expect(await report([runId, "--md"], repo)).not.toContain("test unconfigured proof");
  const bundle = join(journal.dir, "reopened.json");
  await report([runId, "--bundle", bundle], repo);
  expect(JSON.parse(readFileSync(bundle, "utf8"))).not.toHaveProperty("testProof");

  const cycle = [
    { ts: "t", event: "tip-verify-start", data: { tip: "abc", gates: ["build", "test"] } },
    { ts: "t", event: "tip-verify-failed", data: { gate: "build", tip: "abc" } },
    { ts: "t", event: "tip-verify-failed", data: { gate: "test", tip: "abc", tipOnly: true } },
  ];
  expect(runEndTipProof(cycle)).toEqual({ kind: "failed", tip: "abc", tipOnlyTestFailed: true });

  const ended = summarize([
    { ts: "2026-12-10T00:00:00Z", event: "run-start", data: { runId: "run-1" } },
    { ts: "2026-12-10T00:00:01Z", event: "run-end", data: { runId: "run-1", done: [], failed: [], human: [], blocked: [], pending: [],
      testProof: { kind: "unconfigured" }, tipProof: "malformed" } },
  ] as never, { tasks: [] } as never, null, false, 1700000000, {}, [], {});
  expect(JSON.stringify(ended)).toContain("unconfigured");
  expect(JSON.stringify(ended)).not.toContain("malformed");
}, 60_000);

test("the class A exit accepts complete green records under the shared base no tests default and rejects missing red or skipped files", () => {
  const { repo } = setupRepo([task], script);
  const yaml = readFileSync(repoOverlayPath(repo), "utf8");
  expect(yaml.match(/\bnoTests"?\s*:/g)).toHaveLength(1);
  expect(parse(yaml).gates).toEqual(NO_TESTS_DECLARATION);
  const resolved = resolveTestIntent(repo, loadConfig(repo));
  expect(resolved.intent).toBe("declared-no-tests");
  expect(resolved.commands).not.toHaveProperty("test");

  expect(new Set(CLASS_A_FILES).size).toBe(52);
  expect(CLASS_A_FILES).toEqual(expect.arrayContaining(CLASS_A_DRY_ACTIVATION_EXCEPTIONS));
  const head = "a".repeat(40);
  const green: CiRecord = {
    schema: RECORD_SCHEMA, head, shard: null, reason: "passed", tests: [], unhandled: [],
    files: CLASS_A_FILES.map(file => ({ file, project: "suite", state: "passed", durationMs: 1 })),
  };
  const [first, ...rest] = green.files;
  const cohort = (firstRecord: CiRecord) => [
    { ...firstRecord, shard: { index: 1, count: 2 } },
    { ...green, files: rest, shard: { index: 2, count: 2 } },
  ];
  expect(checkClassARecords(head, cohort({ ...green, files: [first!] }))).toEqual([]);
  expect(checkClassARecords(head, [{ ...green, files: rest }])).toContain(`${first!.file} is missing`);
  for (const state of ["failed", "skipped", "pending"] as const) {
    expect(checkClassARecords(head, cohort({ ...green, files: [{ ...first!, state }] }))).toContain(`${first!.file} is ${state}`);
  }
  expect(checkClassARecords(head, [{ ...green, head: "b".repeat(40) }])).toContain(`${first!.file} is missing`);
  const [firstShard, secondShard] = cohort({ ...green, files: [first!] });
  expect(checkClassARecords(head, [firstShard, { ...secondShard, shard: firstShard!.shard }]))
    .toContain("record 2 does not belong to one shard cohort");
  expect(checkClassARecords(head, [green, { ...firstShard, files: [] }])).toContain("shard cohort is incomplete");
  expect(checkClassARecords(head, [green, green])).toContain(`${first!.file} appears more than once in the cohort`);
  expect(checkClassARecords(head, [{ ...green, reason: "interrupted" }])).toContain("record 1 was interrupted");
});
