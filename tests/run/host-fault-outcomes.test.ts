// Queue row 586 cells (a) and (c); OBSERVER R135, N261 (D-2187 add.651). In run 9316 a faulted host's red charged
// two repairs and failed its task, and the tip verify row recorded cause regression. These drive the production
// daemon (fake adapter, subprocess driver, zero tokens) with a physical stand-in vitest runner that writes the
// nonce-bound production report, so the host-fault majority (src/gates/host-fault.ts) is read where it ships.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { afterEach, describe, expect, test, vi } from "vitest";
import { approve } from "../../src/cli/commands/approve.js";
import { resetCalmWindowForTests, setCalmWindowForTests } from "../../src/gates/baseline.js";
import * as gateRunner from "../../src/gates/run-gates.js";
import { runDaemon } from "../../src/run/daemon.js";
import { foldOwedChecks, Journal, type JournalEvent } from "../../src/run/journal.js";
import { readOperatorState } from "../../src/run/operator-state.js";
import { loadGraph } from "../../src/graph/graph.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const SLOW = "tests/slow.test.ts";
const of = (evs: JournalEvent[], event: string) => evs.filter((e) => e.event === event && e.taskId === "T1");
const testRows = (evs: JournalEvent[]) => of(evs, "gate-result").filter((e) => e.data.gate === "test");
const afterResume = (all: JournalEvent[]) => all.slice(all.map((e) => e.event).lastIndexOf("run-resume") + 1);
// The fixture's own failure identities: a launch failure or a missing report cannot supply them.
const FAULT_IDS = [0, 1, 2].map((i) => `FAIL ${SLOW} > case ${i}: A system error occurred: uv_os_get_passwd returned ENOENT (no such file or directory)`);
const ASSERT_IDS = [0, 1, 2].map((i) => `FAIL ${SLOW} > case ${i}: expected 1 to be 2`);

afterEach(() => { vi.restoreAllMocks(); gateRunner.resetLoadProviderForTests(); resetCalmWindowForTests(); });

type Mode = "fault" | "assert" | "green";

/** A stand-in runner resolved as vitest. Green until the worker lands t1.txt; then each payload reads its mode
 * (the tip verify's checkout reads `tipMode`): `fault` fails three bodies on a libuv SystemError, `assert`
 * fails them on an ordinary assertion. */
function hostRepo(mode: Mode, tipMode: Mode = mode) {
  const dir = makeTestTempDir("tickmarkr-host-fault-");
  const bin = join(dir, "vitest");
  const setMode = (task: Mode, tip: Mode = task) => {
    writeFileSync(join(dir, "mode"), task);
    writeFileSync(join(dir, "tip-mode"), tip);
  };
  setMode(mode, tipMode);
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), args = process.argv.slice(2), slow = ${JSON.stringify(SLOW)};
const filters = args.filter(a => !a.startsWith('-') && a.endsWith('.test.ts'));
const files = [slow].filter(f => !filters.length || filters.some(q => q === f || q.endsWith('/' + f)));
if (args[0] === 'list') { console.log(JSON.stringify(files.map(f => ({ file: path.resolve(f) })))); process.exit(0); }
const tip = process.cwd().includes('tip-verify') || process.cwd().includes('tickmarkr-verify');
const mode = fs.existsSync('t1.txt') ? fs.readFileSync(${JSON.stringify(dir)} + (tip ? '/tip-mode' : '/mode'), 'utf8').trim() : 'green';
fs.appendFileSync(${JSON.stringify(join(dir, "calls.log"))}, JSON.stringify({ cwd: process.cwd(), mode }) + '\\n');
const red = mode !== 'green', nonce = process.env.TICKMARKR_TEST_NONCE, now = Date.now();
const head = mode === 'fault'
  ? { name: 'SystemError', message: 'A system error occurred: uv_os_get_passwd returned ENOENT (no such file or directory)' }
  : { name: 'AssertionError', message: 'expected 1 to be 2' };
const done = red
  ? { at: now, status: 'failed', tests: { passed: 0, failed: 3, skipped: 0 }, failureHeads: [head, head, head],
      failures: [0, 1, 2].map(i => 'FAIL ' + slow + ' > case ' + i + ': ' + head.message),
      evidence: [0, 1, 2].map(i => ({ test: slow + ' > case ' + i, text: '', unavailable: true })) }
  : { at: now, status: 'passed', tests: { passed: 3, failed: 0, skipped: 0 } };
fs.writeFileSync(process.env.TICKMARKR_TEST_REPORT, JSON.stringify({ nonce, requested: files,
  started: Object.fromEntries(files.map(f => [f, now])), completed: Object.fromEntries(files.map(f => [f, done])),
  certificate: { at: now, exitCode: red ? 1 : 0, errors: 0, diagnostics: [] } }));
process.exit(red ? 1 : 0);
`, { mode: 0o755 });
  const { repo, fake } = setupRepo([T("T1", { files: ["t1.txt", "tests/**"], gates: ["build", "test", "lint", "evidence", "scope"] })], {
    consult: { action: "human", notes: "operator decides" },
    tasks: { T1: [{ shell: `echo one > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "t1" } },
      ...Array.from({ length: 4 }, (_, i) => ({ shell: `echo r${i} > t1.txt && ${COMMIT} r${i}`, result: { ok: true, summary: `repair ${i}` } }))] },
  }, stringify({ gates: { build: "true", test: `'${bin}' run`, lint: "true" } }));
  mkdirSync(join(repo, "tests"), { recursive: true });
  writeFileSync(join(repo, SLOW), "// the failing file\n");
  execFileSync("git", ["add", SLOW], { cwd: repo });
  execFileSync("git", ["commit", "--no-gpg-sign", "-q", "-m", "slow test"], { cwd: repo });
  const calls = () => readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { cwd: string; mode: Mode });
  return { repo, fake, setMode, calls };
}

const healthy = () => { gateRunner.setLoadProviderForTests(() => 0); setCalmWindowForTests({ loadProvider: () => 0 }); };

describe("row 586 (a)(c) — a host-fault red is held as infrastructure, red and owed (production daemon, zero tokens)", { timeout: 300_000 }, () => {
  test("a task whose full test reds on a host fault parks as infrastructure with no repair dispatched and its test row still red", async () => {
    healthy();
    const { repo, fake } = hostRepo("fault");
    const runId = "run-host-fault-task";
    const summary = await runDaemon(repo, { adapters: [fake], runId });
    expect(summary.human).toEqual(["T1"]);
    const all = Journal.open(repo, runId).read();
    const rows = testRows(all);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.every((e) => e.data.pass === false)).toBe(true);
    expect(rows.at(-1)!.data).toMatchObject({ pass: false, infra: true, classification: "infra", disposition: "infrastructure", testExecution: "executed" });
    expect(rows.at(-1)!.data.failingTests).toEqual(FAULT_IDS);
    expect(of(all, "task-human").at(-1)!.data.kind).toBe("infra");
    expect(of(all, "repair-attempt")).toEqual([]);
    expect(of(all, "task-dispatch")).toHaveLength(1);
    expect(of(all, "merge")).toEqual([]);
    expect(of(all, "task-failed")).toEqual([]);
  });

  test("a tip verify red on a host fault records cause infra and the tip stays failed and owed", async () => {
    healthy();
    const { repo, fake, calls } = hostRepo("green", "fault");
    const runId = "run-host-fault-tip";
    const summary = await runDaemon(repo, { adapters: [fake], runId });
    expect(summary.done).toEqual(["T1"]);
    expect(summary.tipVerify).toBe("failed");
    const all = Journal.open(repo, runId).read();
    expect(all.filter((e) => e.event === "run-end").map((e) => e.data.tipVerify)).toEqual(["failed"]);
    expect(calls().some((c) => c.mode === "fault")).toBe(true);
    const failed = all.filter((e) => e.event === "tip-verify-failed" && e.data.gate === "test");
    expect(failed.length).toBeGreaterThanOrEqual(1);
    for (const row of failed) expect(row.data).toMatchObject({ cause: "infra", fingerprints: FAULT_IDS });
    expect(all.some((e) => e.event === "tip-verify" && e.data.gate === "test" && e.data.pass === true)).toBe(false);
    const basis = String(all.length);
    const state = readOperatorState({ events: all, graph: loadGraph(repo), basis, owed: { basis, fold: foldOwedChecks(all, repo) } });
    expect(state.currentTip).toBe("failed");
    expect(state.green).toBe(false);
    // owed: the red was not stored as a reusable proof — a resume measures the tip again and reds the same way
    const tipRuns = calls().filter((c) => c.mode === "fault").length;
    const resumed = await runDaemon(repo, { adapters: [fake], runId, resume: true });
    expect(resumed.tipVerify).toBe("failed");
    const post = afterResume(Journal.open(repo, runId).read());
    expect(post.filter((e) => e.event === "run-end").map((e) => e.data.tipVerify)).toEqual(["failed"]);
    expect(calls().filter((c) => c.mode === "fault").length).toBeGreaterThan(tipRuns);
    expect(post.some((e) => e.event === "tip-verify-cached")).toBe(false);
    const again = post.filter((e) => e.event === "tip-verify-failed" && e.data.gate === "test");
    expect(again.length).toBeGreaterThanOrEqual(1);
    for (const row of again) expect(row.data).toMatchObject({ cause: "infra", fingerprints: FAULT_IDS });
  });

  test("a recheck on a healthy host whose red is an ordinary assertion is a regression that funds its repair", async () => {
    healthy();
    const { repo, fake, setMode } = hostRepo("fault");
    const runId = "run-host-fault-recheck";
    expect((await runDaemon(repo, { adapters: [fake], runId })).human).toEqual(["T1"]);
    const first = Journal.open(repo, runId).read();
    expect(of(first, "repair-attempt")).toEqual([]);
    expect(testRows(first).at(-1)!.data).toMatchObject({ pass: false, infra: true, classification: "infra" });
    expect(testRows(first).at(-1)!.data.failingTests).toEqual(FAULT_IDS);
    // the host is healthy now; the same tree reds on an ordinary assertion
    setMode("assert");
    await approve([runId, "T1", "--recheck", "--on-red", "repair", "--by", "op"], repo);
    await runDaemon(repo, { adapters: [fake], runId, resume: true });
    const post = afterResume(Journal.open(repo, runId).read());
    const red = testRows(post)[0]!;
    expect(red.data).toMatchObject({ pass: false, classification: "regression", disposition: "behavioral", testExecution: "executed" });
    expect(red.data.infra).not.toBe(true);
    expect(red.data.failingTests).toEqual(ASSERT_IDS);
    // the repair is funded by THIS recheck's red: between the failed battery and the next dispatch, nothing else
    const battery = post.findIndex((e) => e.event === "recheck-battery" && e.taskId === "T1");
    expect(battery).toBeGreaterThan(post.indexOf(red));
    expect(post[battery]!.data.pass).toBe(false);
    const dispatch = post.findIndex((e, i) => i > battery && e.event === "task-dispatch" && e.taskId === "T1");
    expect(dispatch).toBeGreaterThan(battery);
    expect(post.slice(0, battery).filter((e) => e.event === "task-dispatch" && e.taskId === "T1")).toEqual([]);
    const funded = post.slice(battery + 1, dispatch).filter((e) => e.event === "repair-attempt" && e.taskId === "T1");
    expect(funded).toHaveLength(1);
    expect(funded[0]!.data).toMatchObject({ repair: 1, charge: 1, gates: ["test"] });
    for (const id of ASSERT_IDS) expect(String(funded[0]!.data.findings)).toContain(id);
    expect(String(funded[0]!.data.findings)).toContain("classification: regression");
    expect(post[dispatch]!.data.retryMode).toBe("repair");
  });
});
