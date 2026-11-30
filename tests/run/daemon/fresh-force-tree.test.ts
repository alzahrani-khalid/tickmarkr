import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { stringify } from "yaml";
import { shq } from "../../../src/adapters/types.js";
import * as gates from "../../../src/gates/run-gates.js";
import { loadGraph } from "../../../src/graph/graph.js";
import { owesOutsideScopeRefresh, runDaemon } from "../../../src/run/daemon.js";
import { shGitOk } from "../../../src/run/git.js";
import { Journal } from "../../../src/run/journal.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../../helpers/tmprepo.js";

const OUTSIDE = "tests/outside.test.ts";
const FAILURE = `FAIL ${OUTSIDE} > reads work\nAssertionError: expected one to be two`;
const CERTIFICATE = "runner-level diagnostic: never-started 0; reporter errors 0; runner vitest";
const EMPTY = "git commit --allow-empty --no-gpg-sign -m";
const CHANGE = `echo changed > work.txt && ${COMMIT} change`;

afterEach(() => vi.restoreAllMocks());

async function runRepair(repair: string) {
  const dir = makeTestTempDir("tkr-force-tree-");
  const script = join(dir, "test.sh");
  const log = join(dir, "executed");
  writeFileSync(script, `[ -f work.txt ] || exit 0
git rev-parse 'HEAD^{tree}' >> ${shq(log)}
[ "$(cat work.txt)" != changed ] || exit 0
printf '%s\\n' '${FAILURE}'
exit 1
`);
  const { repo, fake } = setupRepo(
    [T("T1", { files: ["work.txt"], gates: ["build", "test", "lint", "evidence", "scope"] })],
    { tasks: { T1: [
      { shell: `echo work > work.txt && ${COMMIT} work`, result: { ok: true, summary: "initial work" } },
      { shell: repair, result: { ok: true, summary: "repair" } },
    ] }, consult: { action: "human", notes: "unexpected extra repair" } },
    stringify({ gates: { test: `sh ${shq(script)}` } }),
  );
  mkdirSync(join(repo, "tests"));
  writeFileSync(join(repo, OUTSIDE), "// File attributed by the scripted runner.\n");
  await shGitOk("git add tests && git commit --no-gpg-sign -m fixture", repo);
  const original = gates.runGates;
  vi.spyOn(gates, "runGates").mockImplementation((task, ctx) => original(task, {
    ...ctx,
    onGate: async (event) => {
      if (event.phase === "end" && event.result.gate === "test" && !event.result.pass) {
        event.result.meta = { ...event.result.meta, classification: "regression", failingFiles: [OUTSIDE], fullSuite: true };
        // Supply the runner certificate at the result boundary, after the scripted output is formatted.
        event.result.details += `\n${CERTIFICATE}`;
      }
      await ctx.onGate?.(event);
    },
  }));
  // The isolated observation reports the same failure. The full gate and its cache run for real.
  vi.spyOn(gates, "reobserveTestFiles").mockResolvedValue({ gate: "test", pass: false, details: FAILURE,
    meta: { classification: "regression", manifest: [OUTSIDE], failingFiles: [OUTSIDE] } });
  const runId = "run-force-tree";
  const result = await runDaemon(repo, { adapters: [fake], runId });
  const rows = Journal.open(repo, runId).read().filter((e) => e.taskId === "T1");
  const tests = rows.filter((e) => e.event === "gate-result" && e.data.gate === "test");
  const forces = rows.filter((e) => e.event === "gate-fresh-forced" && e.data.reason === "no-commit-out-of-scope-red");
  return { repo, result, rows, tests, forces, executedTrees: readFileSync(log, "utf8").trim().split("\n") };
}

test("after an outside scope red a repair that makes an empty commit gets one fresh test execution keyed on the unchanged tree", async () => {
  const { result, rows, tests, forces, executedTrees } = await runRepair(`${EMPTY} empty`);
  expect(result.human).toEqual(["T1"]);
  expect(tests.map((e) => [e.data.attempt, e.data.pass, e.data.testExecution])).toEqual([
    [0, false, "executed"], [1, false, "executed"],
  ]);
  const [red, fresh] = tests;
  expect(fresh!.data.commit).not.toBe(red!.data.commit);
  expect(executedTrees).toEqual([red!.data.tree, red!.data.tree]);
  expect(fresh!.data.tree).toBe(red!.data.tree);
  expect(forces).toHaveLength(1);
  expect(rows.filter((e) => e.event === "gate-rerun" && e.data.gate === "test").map((e) => e.data)).toEqual([
    { gate: "test", reason: "cached-red-discarded", bypass: "out-of-scope-fresh" },
  ]);
  expect(rows.some((e) => e.event === "gate-reused-verdict" && e.data.gate === "test")).toBe(false);
}, 60_000);

test("a commit that reverts to the red tree owes the fresh force and a second empty commit owes nothing more", async () => {
  const { repo, rows, tests, forces } = await runRepair(`${CHANGE} && git revert --no-edit HEAD`);
  expect(tests).toHaveLength(2);
  expect(forces).toHaveLength(1);
  const [red, restored] = tests.map((e) => e.data);
  expect(restored!.commit).not.toBe(red!.commit);
  expect(restored!.tree).toBe(red!.tree);
  expect(restored!.testExecution).toBe("executed");
  const head = String(restored!.subjectHead);
  const changedTree = (await shGitOk(`git rev-parse ${shq(`${head}^^{tree}`)}`, repo)).trim();
  expect(changedTree).not.toBe(restored!.tree);

  const task = loadGraph(repo).tasks[0]!;
  const tree = String(restored!.tree);
  const secondEmpty = (await shGitOk(`git commit-tree ${shq(tree)} -p ${shq(head)} -m 'second empty repair'`, repo)).trim();
  const next = { commit: secondEmpty, tree };
  const latestRed = [tests[1]!];
  // The forced red itself would qualify for another empty-commit repair without the history bound.
  expect(owesOutsideScopeRefresh(task, latestRed, [], next)).toBe(true);
  expect(owesOutsideScopeRefresh(task, latestRed, rows, next)).toBe(false);
  expect(owesOutsideScopeRefresh(task, latestRed, [], { ...next, tree: changedTree })).toBe(false);

  const olderRed = [{ ...tests[0]!, data: { ...red, tree: undefined } }];
  expect(owesOutsideScopeRefresh(task, olderRed, [], next)).toBe(false);
  expect(owesOutsideScopeRefresh(task, olderRed, [], { commit: next.commit })).toBe(false);
  expect(owesOutsideScopeRefresh(task, olderRed, [], { commit: String(red!.commit), tree })).toBe(true);
  const legacyForce = { ...forces[0]!, data: { ...forces[0]!.data, tree: undefined } };
  expect(owesOutsideScopeRefresh(task, latestRed, [legacyForce], next)).toBe(true);
  expect(owesOutsideScopeRefresh(task, latestRed, [legacyForce], { commit: String(restored!.commit), tree })).toBe(false);
}, 60_000);

test("every test gate result row records the tree the verdict cache keys on", async () => {
  const { repo, result, tests, forces, executedTrees } = await runRepair(CHANGE);
  expect(result.done).toEqual(["T1"]);
  expect(forces).toEqual([]);
  expect(tests.map((e) => [e.data.pass, e.data.testExecution])).toEqual([[false, "executed"], [true, "executed"]]);
  const trees = tests.map((e) => e.data.tree);
  expect(new Set(trees).size).toBe(2);
  expect(trees).toEqual(executedTrees.slice(0, 2));
  const verdicts = join(repo, ".tickmarkr", "verdicts");
  const cachedTrees = readdirSync(verdicts).map((name) => JSON.parse(readFileSync(join(verdicts, name), "utf8")).identity)
    .filter((id) => id.gate === "test" && id.scope === "battery").map((id) => id.tree);
  expect(cachedTrees.sort()).toEqual([...trees].sort());
}, 60_000);

test("the gate fresh forced row of an outside scope red records the tree it forced", async () => {
  const { tests, forces, executedTrees } = await runRepair("true");
  expect(executedTrees).toHaveLength(2);
  expect(tests).toHaveLength(2);
  const [red, fresh] = tests.map((e) => e.data);
  const [tree] = executedTrees;
  expect(tree).toMatch(/^[0-9a-f]{40}$/);
  expect(red!.tree).toBe(tree);
  expect(fresh!.tree).toBe(tree);
  expect(forces.map((e) => e.data)).toEqual([{
    gate: "test", attempt: 1, priorAttempt: 0, reason: "no-commit-out-of-scope-red", commit: fresh!.commit, tree,
  }]);
}, 60_000);
